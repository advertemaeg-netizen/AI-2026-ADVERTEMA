import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { isMetaHost, mediaUrl, sniffMedia } from '@/lib/meta/media'
import { channelCredentials, GRAPH } from '@/lib/meta/send'

/**
 * THE LIVE CHECK OF HOW META DELIVERS MEDIA (2026-12-17): A TEMPORARY PROBE,
 * REMOVED AFTER THE CHECKS. Meta's docs leave open what a voice note's or an
 * image's webhook carries beyond the id (WhatsApp: an id, or a URL too?) and,
 * for Messenger and Instagram, whether the URL needs the channel's token and
 * how long it lives. Nothing here is assumed: this writes down what is
 * observed, on the channels it is switched on for and nowhere else.
 *
 * SWITCHED ON BY ONE VARIABLE: META_MEDIA_PROBE_CHANNELS, a comma-separated
 * list of OUR channel ids (channels.id). Unset, or a channel not in it, this
 * does nothing at all: no request, no log. The list is the test client's
 * channels, never the review clinic's.
 *
 * WHAT IT LOGS IS SHAPE, NEVER CONTENT (the rule of src/lib/meta/webhook.ts):
 *   - key names and JavaScript types of the objects a media message carries
 *     ("audio": {"id": "string", "voice": "boolean"}), never a value;
 *   - for a URL: its scheme, the last two labels of its host, how many path
 *     segments it has, the NAMES of its query parameters and its length
 *     rounded up to 50; never the URL, an id, a token or a person;
 *   - for a fetch: the HTTP status, with or without the channel's token, the
 *     Content-Type and Content-Length, what the first bytes say the file is
 *     (sniffMedia), and, for a file that is none of the types we read, its
 *     first eight bytes in hex (a container's signature, not content).
 * Nothing is stored. The bytes after the first chunk are never read.
 *
 * THE LIFETIME is seen by fetching the same URL again later: WhatsApp's is
 * documented as five minutes, so +1 and +6 minutes; Messenger's and
 * Instagram's is not, so +1, +10 and +60 minutes. The timers live in this
 * process and are unref'd: a deploy ends them, and the check is run again.
 *
 * It never throws into the webhook, and never waits for it: a delivery is
 * handled exactly as without it.
 */

const SOURCE = 'media-probe'
const TIMEOUT_MS = 20_000
/** Probes started by this process, at most: the test client sends a handful of messages */
const MAX_PROBES = 30
const WHATSAPP_AGAIN_MS = [60_000, 360_000]
const MESSAGING_AGAIN_MS = [60_000, 600_000, 3_600_000]
/** The types a delivery's media may carry; a sticker, video and document are looked at too, to see their shapes */
const WHATSAPP_MEDIA = ['audio', 'image', 'sticker', 'video', 'document']

let started = 0

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : [])
const text = (value: unknown) => (typeof value === 'string' ? value : undefined)

/** The channels the probe is switched on for */
export function probeChannelIds(raw: string | undefined = process.env.META_MEDIA_PROBE_CHANNELS): Set<string> {
  return new Set((raw ?? '').split(',').map((id) => id.trim()).filter(Boolean))
}

const SAFE_NAME = /^[A-Za-z0-9_.:-]{1,40}$/
const safeName = (name: string) => (SAFE_NAME.test(name) ? name : '[odd]')

/** What a value is, never what it says */
function typeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return `array(${value.length})`
  return typeof value
}

/** The key names of an object and the type of each value: the object's shape */
export function shapeOf(value: unknown): Record<string, string> {
  if (!isObject(value)) return {}
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [safeName(key), typeOf(v)]))
}

/** A URL's form, with nothing in it that identifies content */
export function describeUrl(raw: string): Record<string, unknown> {
  try {
    const url = new URL(raw)
    return {
      scheme: url.protocol.replace(':', ''),
      hostSuffix: url.hostname.split('.').slice(-2).join('.'),
      pathSegments: url.pathname.split('/').filter(Boolean).length,
      queryKeys: [...new Set([...url.searchParams.keys()].map(safeName))],
      lengthUpTo: Math.ceil(raw.length / 50) * 50,
    }
  } catch {
    return { unparseable: true, lengthUpTo: Math.ceil(raw.length / 50) * 50 }
  }
}

type Seen = {
  /** The business id the delivery names: the phone_number_id, or the Page or Instagram account id */
  businessId: string
  platform: 'whatsapp' | 'messenger' | 'instagram'
  /** What the message is called in the claim: the wamid, or the mid */
  messageId: string
  mediaType: string
  shape: Record<string, unknown>
  /** What to fetch from */
  id?: string
  url?: string
}

/** Every media-bearing message of a delivery, with its shape; read from the raw payload, not the parsers' view */
export function seenMedia(payload: unknown): Seen[] {
  const body = isObject(payload) ? payload : {}
  const out: Seen[] = []
  if (body.object === 'whatsapp_business_account') {
    for (const entry of list(body.entry)) {
      for (const change of list(entry.changes)) {
        if (change.field !== 'messages') continue
        const value = isObject(change.value) ? change.value : {}
        const businessId = text(isObject(value.metadata) ? value.metadata.phone_number_id : undefined)
        if (!businessId) continue
        for (const message of list(value.messages)) {
          const type = text(message.type)
          const messageId = text(message.id)
          if (!type || !messageId || !WHATSAPP_MEDIA.includes(type)) continue
          const node = isObject(message[type]) ? (message[type] as Json) : {}
          const url = text(node.url)
          out.push({
            businessId,
            platform: 'whatsapp',
            messageId,
            mediaType: type,
            shape: { message: shapeOf(message), [type]: shapeOf(node), ...(url ? { url: describeUrl(url) } : {}) },
            ...(text(node.id) ? { id: text(node.id) } : {}),
            ...(url ? { url } : {}),
          })
        }
      }
    }
    return out
  }
  if (body.object !== 'page' && body.object !== 'instagram') return out
  for (const entry of list(body.entry)) {
    const businessId = text(entry.id)
    if (!businessId) continue
    for (const event of list(entry.messaging)) {
      const message = isObject(event.message) ? event.message : undefined
      const messageId = text(message?.mid)
      const attachments = list(message?.attachments)
      if (!message || !messageId || message.is_echo === true || attachments.length === 0) continue
      const first = attachments[0]
      const payloadObject = isObject(first.payload) ? first.payload : {}
      const url = text(payloadObject.url)
      out.push({
        businessId,
        platform: body.object === 'page' ? 'messenger' : 'instagram',
        messageId,
        mediaType: text(first.type) ?? 'unknown',
        shape: {
          message: shapeOf(message),
          attachments: attachments.length,
          attachment: shapeOf(first),
          payload: shapeOf(payloadObject),
          ...(url ? { url: describeUrl(url) } : {}),
        },
        ...(url ? { url } : {}),
      })
    }
  }
  return out
}

const line = (fields: Record<string, unknown>) => console.info(`[${SOURCE}]`, JSON.stringify(fields))

type Looked = { status: number | null; contentType: string | null; contentLength: number | null; sniffed?: string | null; headerHex?: string; error?: string }

/** One GET, only its first chunk read: status, headers, and what the first bytes say the file is */
async function look(raw: string, token: string | null, sniff: boolean): Promise<Looked> {
  const url = mediaUrl(raw)
  if (!url) return { status: null, contentType: null, contentLength: null, error: 'url_refused' }
  try {
    const response = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(TIMEOUT_MS) })
    const length = Number(response.headers.get('content-length'))
    const seen: Looked = {
      status: response.status,
      contentType: response.headers.get('content-type')?.split(';')[0].trim().slice(0, 60) ?? null,
      contentLength: response.headers.has('content-length') && Number.isFinite(length) ? length : null,
    }
    if (response.ok && sniff && response.body) {
      const reader = response.body.getReader()
      const head: Buffer[] = []
      let got = 0
      while (got < 12) {
        const { done, value } = await reader.read()
        if (done) break
        head.push(Buffer.from(value))
        got += value.byteLength
      }
      const bytes = Buffer.concat(head)
      seen.sniffed = sniffMedia(bytes)
      if (!seen.sniffed) seen.headerHex = bytes.subarray(0, 8).toString('hex')
      await reader.cancel().catch(() => {})
    } else {
      await response.body?.cancel().catch(() => {})
    }
    return seen
  } catch (cause) {
    return { status: null, contentType: null, contentLength: null, error: cause instanceof Error ? cause.name : 'error' }
  }
}

/** The same URL with and without the channel's token (the token only to Meta's own hosts), logged */
async function checkUrl(base: Record<string, unknown>, raw: string, token: string | null, afterSeconds: number) {
  const host = mediaUrl(raw)?.hostname.toLowerCase() ?? ''
  const first = afterSeconds === 0
  line({ ...base, kind: 'fetch', afterSeconds, tokenSent: false, ...(await look(raw, null, first)) })
  if (token && isMetaHost(host)) line({ ...base, kind: 'fetch', afterSeconds, tokenSent: true, ...(await look(raw, token, first)) })
}

async function probeOne(seen: Seen, channelId: string, supabase: SupabaseClient, schedule: Scheduler) {
  const base = { channelId, platform: seen.platform, mediaType: seen.mediaType }
  line({ ...base, kind: 'shape', shape: seen.shape })
  const { token } = await channelCredentials(supabase, channelId)
  let url = seen.url ?? null
  if (seen.platform === 'whatsapp') {
    // The id's own route: GET /{media-id}, whose answer is a URL good for five minutes
    if (!seen.id || !token) return line({ ...base, kind: 'lookup', skipped: seen.id ? 'no_token' : 'no_media_id' })
    try {
      const response = await fetch(`${GRAPH}/${encodeURIComponent(seen.id)}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) })
      const answer = (await response.json().catch(() => ({}))) as Json
      const answerUrl = text(answer.url)
      line({ ...base, kind: 'lookup', status: response.status, shape: { ...shapeOf(answer), ...(answerUrl ? { url: describeUrl(answerUrl) } : {}) } })
      if (!response.ok) return
      url = answerUrl ?? null
    } catch (cause) {
      return line({ ...base, kind: 'lookup', error: cause instanceof Error ? cause.name : 'error' })
    }
  }
  if (!url) return line({ ...base, kind: 'fetch', skipped: 'no_url' })
  const target = url
  await checkUrl(base, target, token, 0)
  for (const ms of seen.platform === 'whatsapp' ? WHATSAPP_AGAIN_MS : MESSAGING_AGAIN_MS) {
    schedule(() => {
      checkUrl(base, target, token, ms / 1000).catch(() => {})
    }, ms)
  }
}

export type Scheduler = (run: () => void, ms: number) => void
const realSchedule: Scheduler = (run, ms) => {
  setTimeout(run, ms).unref()
}

/**
 * Called by the webhook with the raw delivery, after its messages were claimed. `channelFor` is the
 * route's own mapping from the business id to our channel; `fresh` is the ids that are new (a retry is
 * not probed twice). Resolves when the first looks are done; never rejects.
 */
export async function probeMediaDelivery({
  payload,
  supabase,
  channelFor,
  fresh,
  schedule = realSchedule,
  channels = probeChannelIds(),
}: {
  payload: unknown
  supabase: SupabaseClient
  channelFor: (businessId: string) => string | null
  fresh: ReadonlySet<string>
  schedule?: Scheduler
  channels?: ReadonlySet<string>
}): Promise<void> {
  if (channels.size === 0) return
  try {
    for (const seen of seenMedia(payload)) {
      const channelId = channelFor(seen.businessId)
      if (!channelId || !channels.has(channelId) || !fresh.has(seen.messageId)) continue
      if (started >= MAX_PROBES) return line({ kind: 'limit', maxProbes: MAX_PROBES })
      started += 1
      await probeOne(seen, channelId, supabase, schedule).catch((cause) => line({ kind: 'failed', channelId, error: cause instanceof Error ? cause.name : 'error' }))
    }
  } catch (cause) {
    line({ kind: 'failed', error: cause instanceof Error ? cause.name : 'error' })
  }
}

/** For the tests: the count of probes this process started */
export function resetProbeCount() {
  started = 0
}
