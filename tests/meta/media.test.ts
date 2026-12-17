import { afterEach, describe, expect, it, vi } from 'vitest'
import { AUDIO_TYPES, fetchMedia, IMAGE_TYPES, mediaUrl, sniffMedia } from '@/lib/meta/media'
import { graphCalls, mockGraph, seedClient, serviceClient } from '../harness/helpers'

/**
 * FETCHING A VOICE NOTE OR AN IMAGE (src/lib/meta/media.ts). The token goes
 * only where it belongs, what a file is comes from its bytes, size is
 * bounded before memory is spent, and nothing of the media, its address or
 * the token reaches the log.
 */

const TOKEN = 'EAAG-test-token-never-logged'
const MEDIA_ID = 'MEDIA-ID-never-logged'
const CDN = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=never-logged&hash=never-logged'
const MAX = 1_000

afterEach(() => {
  vi.restoreAllMocks()
})

const pad = (head: number[] | string, length = 64) => Buffer.concat([Buffer.from(head as never, typeof head === 'string' ? 'latin1' : undefined), Buffer.alloc(length)])
const ogg = () => pad('OggS')
const jpeg = () => pad([0xff, 0xd8, 0xff, 0xe0])
const png = () => pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const m4a = () => Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A ', 'latin1'), Buffer.alloc(64)])
const heic = () => Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypheic', 'latin1'), Buffer.alloc(64)])
const webp = () => Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WEBP', 'latin1'), Buffer.alloc(64)])
const pdf = () => pad('%PDF-1.7\n')

const file = (bytes: Buffer, contentType = 'application/octet-stream') => new Response(new Uint8Array(bytes), { headers: { 'content-type': contentType } })
const lookupAnswer = (url = CDN, size?: number) => Response.json({ url, mime_type: 'audio/ogg', sha256: 'x', ...(size !== undefined ? { file_size: size } : {}), id: MEDIA_ID, messaging_product: 'whatsapp' })

async function channel(type: 'whatsapp' | 'messenger' | 'instagram', withToken = true) {
  const seeded = await seedClient()
  const service = serviceClient()
  // A Messenger channel is a Facebook Page: channels.type 'facebook'
  const { data, error } = await service.from('channels').insert({ client_id: seeded.clientId, type: type === 'messenger' ? 'facebook' : type, name: type, external_id: `EXT-${crypto.randomUUID()}` }).select('id').single<{ id: string }>()
  if (error) throw error
  if (withToken) {
    const { error: secretError } = await service.from('channel_secrets').insert({ channel_id: data.id, access_token: TOKEN })
    if (secretError) throw secretError
  }
  return { service, channelId: data.id }
}

function consoleOutput() {
  const spies = (['info', 'warn', 'error', 'log'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}))
  return () => JSON.stringify(spies.flatMap((spy) => spy.mock.calls))
}

describe('what a file is', () => {
  it.each([
    ['ogg', ogg, 'audio/ogg'],
    ['m4a', m4a, 'audio/mp4'],
    ['jpeg', jpeg, 'image/jpeg'],
    ['png', png, 'image/png'],
    ['webp', webp, 'image/webp'],
  ])('a %s is told by its first bytes', (_name, make, mime) => {
    expect(sniffMedia(make())).toBe(mime)
  })

  it.each([
    ['a PDF', pdf],
    ['an iPhone HEIC', heic],
    ['nothing', () => Buffer.alloc(0)],
  ])('%s is none of the types we read', (_name, make) => {
    expect(sniffMedia(make())).toBeNull()
  })

  it('the types a kind may be are the ones OpenAI reads', () => {
    expect(AUDIO_TYPES).toContain('audio/ogg')
    expect(IMAGE_TYPES).not.toContain('image/heic')
  })
})

describe('what a URL may be', () => {
  it.each([
    ['plain http', 'http://lookaside.fbsbx.com/x'],
    ['an IPv4 address', 'https://10.0.0.5/x'],
    ['an IPv6 address', 'https://[::1]/x'],
    ['localhost', 'https://localhost/x'],
    ['a bare name', 'https://metadata/x'],
    ['credentials in it', 'https://user:pass@lookaside.fbsbx.com/x'],
    ['another port', 'https://lookaside.fbsbx.com:8443/x'],
    ['nonsense', 'not a url'],
  ])('refuses %s', (_name, raw) => {
    expect(mediaUrl(raw)).toBeNull()
  })

  it('takes an https URL naming a host', () => {
    expect(mediaUrl(CDN)?.hostname).toBe('lookaside.fbsbx.com')
  })
})

describe('WhatsApp: the media id, then the URL, both with the channel’s token', () => {
  it('exchanges the id for a URL and downloads it, the token on both, and returns the bytes with the type their first bytes name', async () => {
    const { service, channelId } = await channel('whatsapp')
    const output = consoleOutput()
    mockGraph((call) => (call.url.startsWith('https://graph.facebook.com/') ? lookupAnswer(CDN, ogg().length) : file(ogg(), 'audio/ogg')))

    const result = await fetchMedia({ supabase: service, channelId, platform: 'whatsapp', media: { id: MEDIA_ID }, kind: 'audio', maxBytes: MAX })

    expect(result).toEqual({ ok: true, bytes: ogg(), mimeType: 'audio/ogg' })
    expect(graphCalls).toHaveLength(2)
    expect(graphCalls[0].url).toBe(`https://graph.facebook.com/v25.0/${MEDIA_ID}`)
    expect(graphCalls[0].headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(graphCalls[1].url).toBe(CDN)
    expect(graphCalls[1].headers.authorization).toBe(`Bearer ${TOKEN}`)
    const logged = output()
    expect(logged).not.toContain(TOKEN)
    expect(logged).not.toContain(MEDIA_ID)
    expect(logged).not.toContain('never-logged')
  })

  it('a download that is 404 (the five minutes lapsed) asks for a new URL once and downloads again', async () => {
    const { service, channelId } = await channel('whatsapp')
    consoleOutput()
    let downloads = 0
    mockGraph((call) => {
      if (call.url.startsWith('https://graph.facebook.com/')) return lookupAnswer()
      downloads += 1
      return downloads === 1 ? new Response('gone', { status: 404 }) : file(jpeg())
    })

    const result = await fetchMedia({ supabase: service, channelId, platform: 'whatsapp', media: { id: MEDIA_ID }, kind: 'image', maxBytes: MAX })

    expect(result).toMatchObject({ ok: true, mimeType: 'image/jpeg' })
    expect(graphCalls.filter((c) => c.url.startsWith('https://graph.facebook.com/'))).toHaveLength(2)
    expect(downloads).toBe(2)
  })

  it('a second 404 is a refusal, not a loop', async () => {
    const { service, channelId } = await channel('whatsapp')
    consoleOutput()
    mockGraph((call) => (call.url.startsWith('https://graph.facebook.com/') ? lookupAnswer() : new Response('gone', { status: 404 })))
    expect(await fetchMedia({ supabase: service, channelId, platform: 'whatsapp', media: { id: MEDIA_ID }, kind: 'image', maxBytes: MAX })).toEqual({ ok: false, reason: 'download_refused', status: 404 })
    expect(graphCalls).toHaveLength(4)
  })

  it('a lookup Meta refuses is reported with its status and Meta’s code, and nothing is downloaded', async () => {
    const { service, channelId } = await channel('whatsapp')
    const output = consoleOutput()
    mockGraph(() => Response.json({ error: { message: 'Unsupported get request', code: 100, error_subcode: 33, fbtrace_id: 'trace' } }, { status: 400 }))
    expect(await fetchMedia({ supabase: service, channelId, platform: 'whatsapp', media: { id: MEDIA_ID }, kind: 'audio', maxBytes: MAX })).toEqual({ ok: false, reason: 'lookup_refused', status: 400 })
    expect(graphCalls).toHaveLength(1)
    expect(output()).toContain('"code":100')
  })

  it('a file Meta says is over the limit is not downloaded', async () => {
    const { service, channelId } = await channel('whatsapp')
    consoleOutput()
    mockGraph(() => lookupAnswer(CDN, MAX + 1))
    expect(await fetchMedia({ supabase: service, channelId, platform: 'whatsapp', media: { id: MEDIA_ID }, kind: 'audio', maxBytes: MAX })).toEqual({ ok: false, reason: 'too_large' })
    expect(graphCalls).toHaveLength(1)
  })

  it('a download whose Content-Length is over the limit is not read', async () => {
    const { service, channelId } = await channel('whatsapp')
    consoleOutput()
    mockGraph((call) => (call.url.startsWith('https://graph.facebook.com/') ? lookupAnswer() : new Response(new Uint8Array(ogg()), { headers: { 'content-length': String(MAX + 1) } })))
    expect(await fetchMedia({ supabase: service, channelId, platform: 'whatsapp', media: { id: MEDIA_ID }, kind: 'audio', maxBytes: MAX })).toEqual({ ok: false, reason: 'too_large' })
  })

  it('a download that says nothing of its size is cut off at the limit', async () => {
    const { service, channelId } = await channel('whatsapp')
    consoleOutput()
    mockGraph((call) => (call.url.startsWith('https://graph.facebook.com/') ? lookupAnswer() : file(Buffer.concat([ogg(), Buffer.alloc(MAX)]))))
    expect(await fetchMedia({ supabase: service, channelId, platform: 'whatsapp', media: { id: MEDIA_ID }, kind: 'audio', maxBytes: MAX })).toEqual({ ok: false, reason: 'too_large' })
  })

  it('a channel with no token is not configured, and Graph is not called', async () => {
    const { service, channelId } = await channel('whatsapp', false)
    consoleOutput()
    mockGraph(() => lookupAnswer())
    expect(await fetchMedia({ supabase: service, channelId, platform: 'whatsapp', media: { id: MEDIA_ID }, kind: 'audio', maxBytes: MAX })).toEqual({ ok: false, reason: 'not_configured' })
    expect(graphCalls).toHaveLength(0)
  })

  it('a lookup that names a URL we would not fetch is refused', async () => {
    const { service, channelId } = await channel('whatsapp')
    consoleOutput()
    mockGraph(() => lookupAnswer('http://10.0.0.5/secret'))
    expect(await fetchMedia({ supabase: service, channelId, platform: 'whatsapp', media: { id: MEDIA_ID }, kind: 'audio', maxBytes: MAX })).toEqual({ ok: false, reason: 'bad_url' })
    expect(graphCalls).toHaveLength(1)
  })

  it('a request that throws is a network failure', async () => {
    const { service, channelId } = await channel('whatsapp')
    consoleOutput()
    mockGraph(() => {
      throw new TypeError('fetch failed')
    })
    expect(await fetchMedia({ supabase: service, channelId, platform: 'whatsapp', media: { id: MEDIA_ID }, kind: 'audio', maxBytes: MAX })).toEqual({ ok: false, reason: 'network' })
  })
})

describe.each(['messenger', 'instagram'] as const)('%s: the URL as delivered', (platform) => {
  it('is fetched WITHOUT the token first, and returns the bytes', async () => {
    const { service, channelId } = await channel(platform)
    consoleOutput()
    mockGraph(() => file(m4a(), 'audio/mp4'))
    const result = await fetchMedia({ supabase: service, channelId, platform, media: { url: CDN }, kind: 'audio', maxBytes: MAX })
    expect(result).toMatchObject({ ok: true, mimeType: 'audio/mp4' })
    expect(graphCalls).toHaveLength(1)
    expect(graphCalls[0].headers.authorization).toBeUndefined()
  })

  it('is fetched again WITH the token, on a Meta host, when it was refused without one', async () => {
    const { service, channelId } = await channel(platform)
    consoleOutput()
    mockGraph((call) => (call.headers.authorization ? file(jpeg()) : new Response('no', { status: 403 })))
    const result = await fetchMedia({ supabase: service, channelId, platform, media: { url: CDN }, kind: 'image', maxBytes: MAX })
    expect(result).toMatchObject({ ok: true, mimeType: 'image/jpeg' })
    expect(graphCalls.map((c) => c.headers.authorization)).toEqual([undefined, `Bearer ${TOKEN}`])
  })

  it('never sends the token to a host that is not Meta’s, even when it is refused without one', async () => {
    const { service, channelId } = await channel(platform)
    consoleOutput()
    mockGraph(() => new Response('no', { status: 403 }))
    const result = await fetchMedia({ supabase: service, channelId, platform, media: { url: 'https://cdn.example.com/a.jpg' }, kind: 'image', maxBytes: MAX })
    expect(result).toEqual({ ok: false, reason: 'download_refused', status: 403 })
    expect(graphCalls.map((c) => c.headers.authorization)).toEqual([undefined])
  })

  it('needs no token at all when the URL is fetched without one', async () => {
    const { service, channelId } = await channel(platform, false)
    consoleOutput()
    mockGraph(() => file(png()))
    expect(await fetchMedia({ supabase: service, channelId, platform, media: { url: CDN }, kind: 'image', maxBytes: MAX })).toMatchObject({ ok: true, mimeType: 'image/png' })
  })

  it('refuses an http URL and an address without fetching', async () => {
    const { service, channelId } = await channel(platform)
    consoleOutput()
    mockGraph(() => file(png()))
    for (const url of ['http://lookaside.fbsbx.com/x', 'https://169.254.169.254/latest']) {
      expect(await fetchMedia({ supabase: service, channelId, platform, media: { url }, kind: 'image', maxBytes: MAX })).toEqual({ ok: false, reason: 'bad_url' })
    }
    expect(graphCalls).toHaveLength(0)
  })

  it('has nothing to fetch when the delivery named no URL', async () => {
    const { service, channelId } = await channel(platform)
    consoleOutput()
    expect(await fetchMedia({ supabase: service, channelId, platform, media: {}, kind: 'image', maxBytes: MAX })).toEqual({ ok: false, reason: 'not_configured' })
  })
})

describe('what comes back is judged by its bytes', () => {
  it('a PDF where an image was expected is unsupported, whatever the server called it', async () => {
    const { service, channelId } = await channel('messenger')
    const output = consoleOutput()
    mockGraph(() => file(pdf(), 'image/jpeg'))
    expect(await fetchMedia({ supabase: service, channelId, platform: 'messenger', media: { url: CDN }, kind: 'image', maxBytes: MAX })).toEqual({ ok: false, reason: 'unsupported_type' })
    // The type the server claimed is logged, as a type
    expect(output()).toContain('image/jpeg')
  })

  it('an iPhone HEIC is unsupported', async () => {
    const { service, channelId } = await channel('messenger')
    consoleOutput()
    mockGraph(() => file(heic(), 'image/heic'))
    expect(await fetchMedia({ supabase: service, channelId, platform: 'messenger', media: { url: CDN }, kind: 'image', maxBytes: MAX })).toEqual({ ok: false, reason: 'unsupported_type' })
  })

  it('an image where audio was expected is unsupported', async () => {
    const { service, channelId } = await channel('messenger')
    consoleOutput()
    mockGraph(() => file(jpeg(), 'audio/mp4'))
    expect(await fetchMedia({ supabase: service, channelId, platform: 'messenger', media: { url: CDN }, kind: 'audio', maxBytes: MAX })).toEqual({ ok: false, reason: 'unsupported_type' })
  })

  it('a file sent as application/octet-stream is read for what it is', async () => {
    const { service, channelId } = await channel('instagram')
    consoleOutput()
    mockGraph(() => file(webp(), 'application/octet-stream'))
    expect(await fetchMedia({ supabase: service, channelId, platform: 'instagram', media: { url: CDN }, kind: 'image', maxBytes: MAX })).toMatchObject({ ok: true, mimeType: 'image/webp' })
  })
})
