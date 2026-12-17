import 'server-only'
import { isIP } from 'node:net'
import type { SupabaseClient } from '@supabase/supabase-js'
import { channelCredentials, GRAPH } from '@/lib/meta/send'
import { graphRefusal } from '@/lib/meta/graph-log'
import type { InboundMedia } from '@/lib/meta/webhook'

/**
 * FETCHING A VOICE NOTE OR AN IMAGE FROM META (.scratch, 2026-12-17). Bytes in
 * memory and a verdict, nothing more: it stores nothing, reads no audio, and
 * knows nothing of the pipeline. What to do with the bytes, and the limits,
 * are the caller's.
 *
 * HOW EACH CHANNEL HANDS MEDIA OVER (developers.facebook.com, read 2026-12-17):
 *   WhatsApp   the delivery names a media id. GET /{media-id} with the
 *              channel's token answers a URL (and mime_type, file_size) that
 *              lives FIVE MINUTES; the URL is fetched with the same token. A
 *              404 means "ask for a new URL and download again": done once.
 *   Messenger  the attachment's payload.url, as delivered.
 *   Instagram  the same. For both, the docs state neither the URL's lifetime
 *              nor whether the download needs a token. So it is fetched
 *              WITHOUT one first, and the channel's token is added only if
 *              that is refused (401/403) AND the host is Meta's own. Which of
 *              the two is true is what the first live check on the test
 *              client settles; until then neither is assumed.
 *
 * THE TOKEN GOES ONLY WHERE IT BELONGS. A URL read out of a webhook body is
 * signed by Meta, but the token is the channel's own: it is sent to Meta's
 * graph host and to the hosts in META_HOSTS, never anywhere else. A URL must
 * be https, with no credentials in it, a name and not an address, and not a
 * local one.
 *
 * WHAT THE BYTES ARE IS DECIDED BY THE BYTES. The server's Content-Type is
 * only logged: the file's first bytes say what it is (sniff below), and that
 * has to be a type the caller allows. A WhatsApp voice note is Opus in Ogg; a
 * Messenger clip may be m4a or mp4; an iPhone's HEIC is refused here rather
 * than sent on to be refused by the model.
 *
 * SIZE IS BOUNDED THREE WAYS before the memory is spent: WhatsApp's
 * file_size, the response's Content-Length, and the count of bytes read, which
 * stops the read at the limit.
 *
 * NEVER LOGGED: the URL, the media id, the token, the bytes. Logged: the
 * channel, the platform, the failure reason, a status, the mime type the
 * server said (a type, not content).
 */

const SOURCE = 'meta/media'
const LOOKUP_TIMEOUT_MS = 10_000
const DOWNLOAD_TIMEOUT_MS = 20_000

/** Hosts that may be sent the channel's token, besides Graph itself */
const META_HOSTS = ['.fbcdn.net', '.fbsbx.com', '.facebook.com', '.cdninstagram.com', '.instagram.com', '.whatsapp.net']

export type MediaKind = 'audio' | 'image'
export type MediaPlatform = 'whatsapp' | 'messenger' | 'instagram'

export type MediaFailure =
  /** The channel holds no token (WhatsApp), or the delivery named no id or URL */
  | 'not_configured'
  /** The URL is not one to fetch: not https, an address, local, or carrying credentials */
  | 'bad_url'
  /** Meta refused the media id lookup */
  | 'lookup_refused'
  /** Meta refused the download (with the token too, where it may be sent) */
  | 'download_refused'
  | 'too_large'
  /** The bytes are not a type the caller allows */
  | 'unsupported_type'
  | 'timeout'
  | 'network'

export type MediaResult = { ok: true; bytes: Buffer; mimeType: string } | { ok: false; reason: MediaFailure; status?: number }

/** What each kind may be, by what the bytes are. OpenAI reads these audio containers and these images (2026-12-17) */
export const AUDIO_TYPES = ['audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/webm', 'audio/flac'] as const
export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const

const ALLOWED: Record<MediaKind, readonly string[]> = { audio: AUDIO_TYPES, image: IMAGE_TYPES }

const startsWith = (bytes: Buffer, signature: number[], offset = 0) => signature.every((byte, i) => bytes[offset + i] === byte)
const ascii = (bytes: Buffer, start: number, end: number) => bytes.subarray(start, end).toString('latin1')

/** What a file is, from its first bytes; null when it is none of the types we read */
export function sniffMedia(bytes: Buffer): string | null {
  if (bytes.length < 12) return null
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'image/webp'
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WAVE') return 'audio/wav'
  if (ascii(bytes, 0, 4) === 'OggS') return 'audio/ogg'
  if (ascii(bytes, 0, 4) === 'fLaC') return 'audio/flac'
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return 'audio/webm'
  if (ascii(bytes, 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) return 'audio/mpeg'
  // ISO base media: m4a and mp4 alike. HEIC and AVIF carry the same box, with their own brand
  if (ascii(bytes, 4, 8) === 'ftyp') return /^(heic|heix|hevc|mif1|msf1|avif)/.test(ascii(bytes, 8, 12)) ? null : 'audio/mp4'
  return null
}

/** An https URL naming a host, with no credentials in it and nothing local: or null */
export function mediaUrl(raw: string): URL | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null
  if (url.port && url.port !== '443') return null
  const host = url.hostname.toLowerCase()
  if (isIP(host.replace(/^\[|\]$/g, '')) || host === 'localhost' || !host.includes('.') || host.endsWith('.local') || host.endsWith('.internal')) return null
  return url
}

export const isMetaHost = (host: string) => host === 'graph.facebook.com' || META_HOSTS.some((suffix) => host.endsWith(suffix))

type Fetched = { ok: true; bytes: Buffer; contentType: string | null } | { ok: false; reason: MediaFailure; status?: number }

async function download(url: URL, token: string | null, maxBytes: number): Promise<Fetched> {
  let response: Response
  try {
    response = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error && cause.name === 'TimeoutError' ? 'timeout' : 'network' }
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    return { ok: false, reason: 'download_refused', status: response.status }
  }
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {})
    return { ok: false, reason: 'too_large' }
  }
  const chunks: Buffer[] = []
  let total = 0
  try {
    const reader = response.body?.getReader()
    while (reader) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return { ok: false, reason: 'too_large' }
      }
      chunks.push(Buffer.from(value))
    }
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error && cause.name === 'TimeoutError' ? 'timeout' : 'network' }
  }
  return { ok: true, bytes: Buffer.concat(chunks), contentType: response.headers.get('content-type') }
}

type Lookup = { ok: true; url: URL; size: number | null } | { ok: false; reason: MediaFailure; status?: number }

/** WhatsApp: the media id exchanged for a URL (good for five minutes), with the file's size when Meta says it */
async function lookup(channelId: string, token: string, mediaId: string): Promise<Lookup> {
  try {
    const response = await fetch(`${GRAPH}/${encodeURIComponent(mediaId)}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) })
    const answer = (await response.json().catch(() => ({}))) as { url?: unknown; file_size?: unknown; error?: unknown }
    if (!response.ok) {
      console.warn(`[${SOURCE}] lookup refused`, { channelId, status: response.status, ...graphRefusal(answer.error) })
      return { ok: false, reason: 'lookup_refused', status: response.status }
    }
    const url = typeof answer.url === 'string' ? mediaUrl(answer.url) : null
    if (!url) return { ok: false, reason: 'bad_url' }
    return { ok: true, url, size: typeof answer.file_size === 'number' ? answer.file_size : null }
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error && cause.name === 'TimeoutError' ? 'timeout' : 'network' }
  }
}

function judged(fetched: Fetched, kind: MediaKind, log: (reason: MediaFailure, extra?: Record<string, unknown>) => MediaResult): MediaResult {
  if (!fetched.ok) return log(fetched.reason, fetched.status !== undefined ? { status: fetched.status } : {})
  const mimeType = sniffMedia(fetched.bytes)
  if (!mimeType || !ALLOWED[kind].includes(mimeType)) {
    // The server's word is logged, never trusted: a type, not content
    return log('unsupported_type', { claimed: fetched.contentType?.split(';')[0].trim().slice(0, 60) ?? null, bytes: fetched.bytes.length })
  }
  return { ok: true, bytes: fetched.bytes, mimeType }
}

export async function fetchMedia({
  supabase,
  channelId,
  platform,
  media,
  kind,
  maxBytes,
}: {
  supabase: SupabaseClient
  channelId: string
  platform: MediaPlatform
  media: InboundMedia
  kind: MediaKind
  /** The most bytes read; beyond it the answer is 'too_large' and nothing more is read */
  maxBytes: number
}): Promise<MediaResult> {
  const fail = (reason: MediaFailure, extra: Record<string, unknown> = {}): MediaResult => {
    console.warn(`[${SOURCE}] not fetched`, { channelId, platform, kind, reason, ...extra })
    return { ok: false, reason, ...(typeof extra.status === 'number' ? { status: extra.status } : {}) }
  }

  const { token } = await channelCredentials(supabase, channelId)

  if (platform === 'whatsapp') {
    if (!token || !media.id) return fail('not_configured')
    let found = await lookup(channelId, token, media.id)
    if (!found.ok) return fail(found.reason, found.status !== undefined ? { status: found.status } : {})
    if (found.size !== null && found.size > maxBytes) return fail('too_large')
    let fetched = await download(found.url, token, maxBytes)
    if (!fetched.ok && fetched.reason === 'download_refused' && fetched.status === 404) {
      // The URL lapsed (five minutes): ask again, once, as Meta's docs say
      found = await lookup(channelId, token, media.id)
      if (!found.ok) return fail(found.reason, found.status !== undefined ? { status: found.status } : {})
      fetched = await download(found.url, token, maxBytes)
    }
    return judged(fetched, kind, fail)
  }

  if (!media.url) return fail('not_configured')
  const url = mediaUrl(media.url)
  if (!url) return fail('bad_url')
  let fetched = await download(url, null, maxBytes)
  // Refused without a token: the token is added, to Meta's own hosts only
  if (!fetched.ok && fetched.reason === 'download_refused' && (fetched.status === 401 || fetched.status === 403) && token && isMetaHost(url.hostname.toLowerCase())) {
    fetched = await download(url, token, maxBytes)
  }
  return judged(fetched, kind, fail)
}
