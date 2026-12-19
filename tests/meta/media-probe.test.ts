import { createHmac } from 'node:crypto'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POST } from '../../app/api/webhook/meta/route'
import { describeUrl, probeChannelIds, probeMediaDelivery, resetProbeCount, seenMedia, shapeOf } from '@/lib/meta/media-probe'
import { ATTACHMENT_VOICE_OFF_AR } from '@/lib/meta/whatsapp-notices-ar'
import { flushAfter, graphCalls, mockGemini, mockGraph, seedClient, serviceClient } from '../harness/helpers'

/**
 * THE LIVE CHECK OF MEDIA DELIVERY (src/lib/meta/media-probe.ts), temporary.
 * It is off unless META_MEDIA_PROBE_CHANNELS names the channel; it logs shapes
 * and statuses and never a value, a URL, an id or the token; and it never
 * changes what a delivery does.
 */

const APP_SECRET = 'app-secret-for-tests'
const TOKEN = 'EAAG-test-token-never-logged'
const MEDIA_ID = 'MEDIA-ID-never-logged'
const MEDIA_URL = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=value-never-logged&ext=1&hash=hash-never-logged'
const MESSENGER_URL = 'https://scontent.xx.fbcdn.net/v/t1/abc-never-logged/audio.mp4?_nc_sid=sid-never-logged&oh=oh-never-logged'

beforeEach(() => {
  resetProbeCount()
  vi.stubEnv('META_VERIFY_TOKEN', 'verify-token-for-tests')
  vi.stubEnv('META_APP_SECRET', APP_SECRET)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

function consoleOutput() {
  const spies = (['info', 'warn', 'error', 'log'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}))
  return {
    all: () => JSON.stringify(spies.flatMap((spy) => spy.mock.calls)),
    probe: () =>
      spies
        .flatMap((spy) => spy.mock.calls)
        .filter((call) => call[0] === '[media-probe]')
        .map((call) => JSON.parse(String(call[1])) as Record<string, unknown>),
  }
}

const whatsappDelivery = (message: Record<string, unknown>, phoneNumberId: string) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'WABA-1', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '1', phone_number_id: phoneNumberId }, messages: [{ from: '201000000001', id: 'wamid.1', timestamp: '1', ...message }] } }] }],
})
const messagingDelivery = (object: 'page' | 'instagram', pageId: string, message: Record<string, unknown>) => ({
  object,
  entry: [{ id: pageId, messaging: [{ sender: { id: 'PSID-1' }, recipient: { id: pageId }, timestamp: 1, message: { mid: 'm_1', ...message } }] }],
})
const voice = { type: 'audio', audio: { id: MEDIA_ID, mime_type: 'audio/ogg; codecs=opus', sha256: 'x', voice: true } }

const ogg = () => new Response(new Uint8Array(Buffer.concat([Buffer.from('OggS'), Buffer.alloc(64)])), { headers: { 'content-type': 'audio/ogg', 'content-length': '68' } })
const m4a = () => new Response(new Uint8Array(Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A '), Buffer.alloc(64)])), { headers: { 'content-type': 'audio/mp4' } })

async function channel(type: 'whatsapp' | 'facebook' | 'instagram' = 'whatsapp') {
  const seeded = await seedClient()
  const service = serviceClient()
  const externalId = `EXT-${crypto.randomUUID()}`
  const { data, error } = await service.from('channels').insert({ client_id: seeded.clientId, type, name: type, external_id: externalId }).select('id').single<{ id: string }>()
  if (error) throw error
  const { error: secretError } = await service.from('channel_secrets').insert({ channel_id: data.id, access_token: TOKEN })
  if (secretError) throw secretError
  return { service, channelId: data.id, externalId }
}

describe('shapes: names and types, never values', () => {
  it('shapeOf names the keys and types the values', () => {
    expect(shapeOf({ id: 'secret', voice: true, size: 4, nested: {}, list: [1, 2], nothing: null })).toEqual({ id: 'string', voice: 'boolean', size: 'number', nested: 'object', list: 'array(2)', nothing: 'null' })
  })

  it('a key that is not a plain name is not logged as one', () => {
    expect(shapeOf({ 'a key that carries words': 'x' })).toEqual({ '[odd]': 'string' })
  })

  it('describeUrl keeps the form of a URL and none of its content', () => {
    const described = describeUrl(MEDIA_URL)
    expect(described).toEqual({ scheme: 'https', hostSuffix: 'fbsbx.com', pathSegments: 2, queryKeys: ['mid', 'ext', 'hash'], lengthUpTo: 150 })
    expect(JSON.stringify(described)).not.toContain('never-logged')
  })

  it('reads a WhatsApp message’s shape, and whether its media carries a url beside the id', () => {
    const [seen] = seenMedia(whatsappDelivery({ type: 'image', image: { id: MEDIA_ID, mime_type: 'image/jpeg', sha256: 'x', url: MEDIA_URL } }, 'PN-1'))
    expect(seen).toMatchObject({ businessId: 'PN-1', platform: 'whatsapp', messageId: 'wamid.1', mediaType: 'image', id: MEDIA_ID })
    expect(seen.shape).toMatchObject({ image: { id: 'string', mime_type: 'string', sha256: 'string', url: 'string' }, url: { hostSuffix: 'fbsbx.com' } })
  })

  it('reads a Messenger attachment’s shape, and an Instagram one', () => {
    for (const object of ['page', 'instagram'] as const) {
      const [seen] = seenMedia(messagingDelivery(object, 'PAGE-1', { attachments: [{ type: 'audio', payload: { url: MESSENGER_URL } }] }))
      expect(seen).toMatchObject({ businessId: 'PAGE-1', platform: object === 'page' ? 'messenger' : 'instagram', messageId: 'm_1', mediaType: 'audio' })
      expect(seen.shape).toMatchObject({ attachments: 1, attachment: { type: 'string', payload: 'object' }, payload: { url: 'string' }, url: { hostSuffix: 'fbcdn.net', queryKeys: ['_nc_sid', 'oh'] } })
    }
  })

  it('an echo, a text message and a deletion are not media', () => {
    expect(seenMedia(messagingDelivery('page', 'PAGE-1', { is_echo: true, attachments: [{ type: 'image', payload: { url: MESSENGER_URL } }] }))).toEqual([])
    expect(seenMedia(messagingDelivery('page', 'PAGE-1', { text: 'مرحبا' }))).toEqual([])
    expect(seenMedia(whatsappDelivery({ type: 'text', text: { body: 'مرحبا' } }, 'PN-1'))).toEqual([])
  })
})

describe('the channels it is switched on for', () => {
  it('reads a comma-separated list of channel ids', () => {
    expect([...probeChannelIds(' a ,b,, c ')]).toEqual(['a', 'b', 'c'])
    expect(probeChannelIds(undefined).size).toBe(0)
    expect(probeChannelIds('').size).toBe(0)
  })

  it('unset, it asks Meta for nothing and logs nothing', async () => {
    const { service, channelId } = await channel()
    const output = consoleOutput()
    mockGraph(() => ogg())
    await probeMediaDelivery({ payload: whatsappDelivery(voice, 'PN-1'), supabase: service, channelFor: () => channelId, fresh: new Set(['wamid.1']), channels: new Set() })
    expect(graphCalls).toHaveLength(0)
    expect(output.probe()).toEqual([])
  })

  it('a channel that is not listed is left alone, and so is a retry of a delivery', async () => {
    const { service, channelId } = await channel()
    const output = consoleOutput()
    mockGraph(() => ogg())
    const payload = whatsappDelivery(voice, 'PN-1')
    await probeMediaDelivery({ payload, supabase: service, channelFor: () => channelId, fresh: new Set(['wamid.1']), channels: new Set(['some-other-channel']) })
    await probeMediaDelivery({ payload, supabase: service, channelFor: () => channelId, fresh: new Set(), channels: new Set([channelId]) })
    await probeMediaDelivery({ payload, supabase: service, channelFor: () => null, fresh: new Set(['wamid.1']), channels: new Set([channelId]) })
    expect(graphCalls).toHaveLength(0)
    expect(output.probe()).toEqual([])
  })
})

describe('the WhatsApp check', () => {
  it('logs the shape, the lookup, and the URL with and without the token, now and at +1 and +6 minutes: statuses only', async () => {
    const { service, channelId } = await channel()
    const output = consoleOutput()
    mockGraph((call) => {
      if (call.url.startsWith('https://graph.facebook.com/')) return Response.json({ messaging_product: 'whatsapp', url: MEDIA_URL, mime_type: 'audio/ogg', sha256: 'x', file_size: 68, id: MEDIA_ID })
      // Without the token the download fails, as Meta's docs say; with it, the file
      return call.headers.authorization ? ogg() : new Response('no', { status: 401 })
    })
    const timers: { run: () => void; ms: number }[] = []

    await probeMediaDelivery({
      payload: whatsappDelivery(voice, 'PN-1'),
      supabase: service,
      channelFor: () => channelId,
      fresh: new Set(['wamid.1']),
      channels: new Set([channelId]),
      schedule: (run, ms) => timers.push({ run, ms }),
    })

    expect(timers.map((t) => t.ms)).toEqual([60_000, 360_000])
    const first = output.probe()
    expect(first.map((l) => l.kind)).toEqual(['shape', 'lookup', 'fetch', 'fetch'])
    expect(first[0]).toMatchObject({ platform: 'whatsapp', mediaType: 'audio', shape: { audio: { id: 'string', mime_type: 'string', sha256: 'string', voice: 'boolean' } } })
    expect(first[1]).toMatchObject({ status: 200, shape: { url: { hostSuffix: 'fbsbx.com' }, mime_type: 'string', file_size: 'number' } })
    expect(first[2]).toMatchObject({ afterSeconds: 0, tokenSent: false, status: 401 })
    expect(first[3]).toMatchObject({ afterSeconds: 0, tokenSent: true, status: 200, contentType: 'audio/ogg', contentLength: 68, sniffed: 'audio/ogg' })

    for (const timer of timers) timer.run()
    await vi.waitFor(() => expect(output.probe()).toHaveLength(8))
    // The timers run side by side, so their lines come in no fixed order
    const later = output.probe().slice(4).map((l) => [l.afterSeconds, l.tokenSent, l.status] as [number, boolean, number])
    expect(later.sort((a, b) => a[0] - b[0] || Number(a[1]) - Number(b[1]))).toEqual([
      [60, false, 401],
      [60, true, 200],
      [360, false, 401],
      [360, true, 200],
    ])

    const logged = output.all()
    for (const secret of [TOKEN, MEDIA_ID, 'never-logged', 'lookaside']) expect(logged).not.toContain(secret)
  })

  it('a lookup Meta refuses is logged with its status and goes no further', async () => {
    const { service, channelId } = await channel()
    const output = consoleOutput()
    mockGraph(() => Response.json({ error: { message: 'no', code: 100 } }, { status: 400 }))
    await probeMediaDelivery({ payload: whatsappDelivery(voice, 'PN-1'), supabase: service, channelFor: () => channelId, fresh: new Set(['wamid.1']), channels: new Set([channelId]), schedule: () => {} })
    expect(output.probe().map((l) => l.kind)).toEqual(['shape', 'lookup'])
    expect(output.probe()[1]).toMatchObject({ status: 400 })
    expect(graphCalls).toHaveLength(1)
  })
})

describe.each([
  ['Messenger', 'page', 'facebook'],
  ['Instagram', 'instagram', 'instagram'],
] as const)('the %s check', (_name, object, channelType) => {
  it('fetches the URL without the token and with it, now and at +1, +10 and +60 minutes, and says what the first bytes are', async () => {
    const { service, channelId, externalId } = await channel(channelType)
    const output = consoleOutput()
    mockGraph(() => m4a())
    const timers: { run: () => void; ms: number }[] = []

    await probeMediaDelivery({
      payload: messagingDelivery(object, externalId, { attachments: [{ type: 'audio', payload: { url: MESSENGER_URL } }] }),
      supabase: service,
      channelFor: () => channelId,
      fresh: new Set(['m_1']),
      channels: new Set([channelId]),
      schedule: (run, ms) => timers.push({ run, ms }),
    })

    expect(timers.map((t) => t.ms)).toEqual([60_000, 600_000, 3_600_000])
    const first = output.probe()
    expect(first.map((l) => l.kind)).toEqual(['shape', 'fetch', 'fetch'])
    expect(first[1]).toMatchObject({ afterSeconds: 0, tokenSent: false, status: 200, contentType: 'audio/mp4', sniffed: 'audio/mp4' })
    expect(first[2]).toMatchObject({ afterSeconds: 0, tokenSent: true, status: 200 })
    expect(graphCalls[0].headers.authorization).toBeUndefined()
    expect(graphCalls[1].headers.authorization).toBe(`Bearer ${TOKEN}`)
    for (const timer of timers) timer.run()
    await vi.waitFor(() => expect(output.probe()).toHaveLength(9))
    for (const secret of [TOKEN, 'never-logged', 'scontent']) expect(output.all()).not.toContain(secret)
  })

  it('a file that is none of the types we read is logged by its first eight bytes in hex, and nothing else of it', async () => {
    const { service, channelId, externalId } = await channel(channelType)
    const output = consoleOutput()
    mockGraph(() => new Response(new Uint8Array(Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(64)])), { headers: { 'content-type': 'application/pdf' } }))
    await probeMediaDelivery({
      payload: messagingDelivery(object, externalId, { attachments: [{ type: 'file', payload: { url: MESSENGER_URL } }] }),
      supabase: service,
      channelFor: () => channelId,
      fresh: new Set(['m_1']),
      channels: new Set([channelId]),
      schedule: () => {},
    })
    expect(output.probe()[1]).toMatchObject({ sniffed: null, headerHex: Buffer.from('%PDF-1.7').toString('hex') })
  })

  it('never sends the token to a host that is not Meta’s', async () => {
    const { service, channelId, externalId } = await channel(channelType)
    consoleOutput()
    mockGraph(() => m4a())
    await probeMediaDelivery({
      payload: messagingDelivery(object, externalId, { attachments: [{ type: 'audio', payload: { url: 'https://cdn.example.com/a.mp4' } }] }),
      supabase: service,
      channelFor: () => channelId,
      fresh: new Set(['m_1']),
      channels: new Set([channelId]),
      schedule: () => {},
    })
    expect(graphCalls.map((c) => c.headers.authorization)).toEqual([undefined])
  })
})

describe('it never changes what a delivery does', () => {
  it('a request that throws is logged by its error name and never reaches the caller', async () => {
    const { service, channelId, externalId } = await channel('facebook')
    const output = consoleOutput()
    mockGraph(() => {
      throw new TypeError('fetch failed: https://scontent.xx.fbcdn.net/v/t1/abc-never-logged')
    })
    await expect(
      probeMediaDelivery({
        payload: messagingDelivery('page', externalId, { attachments: [{ type: 'image', payload: { url: MESSENGER_URL } }] }),
        supabase: service,
        channelFor: () => channelId,
        fresh: new Set(['m_1']),
        channels: new Set([channelId]),
        schedule: () => {},
      })
    ).resolves.toBeUndefined()
    expect(output.probe().some((l) => l.error === 'TypeError')).toBe(true)
    expect(output.all()).not.toContain('never-logged')
  })

  it('through the webhook: a voice note to a listed channel is stored and answered exactly as before, and the probe has looked', async () => {
    const { service, channelId, externalId } = await channel()
    vi.stubEnv('META_MEDIA_PROBE_CHANNELS', channelId)
    const output = consoleOutput()
    mockGemini(() => Response.json({ error: { message: 'not asked' } }, { status: 503 }))
    mockGraph((call) => {
      if (call.url.endsWith('/messages')) return Response.json({ messaging_product: 'whatsapp', messages: [{ id: `wamid.OUT.${crypto.randomUUID()}` }] })
      if (call.url.startsWith('https://graph.facebook.com/')) return Response.json({ url: MEDIA_URL, mime_type: 'audio/ogg', id: MEDIA_ID })
      return ogg()
    })
    const body = JSON.stringify(whatsappDelivery(voice, externalId))
    const response = await POST(
      new NextRequest('https://app.mudrik-ai.com/api/webhook/meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}` },
        body,
      })
    )
    await flushAfter()
    await vi.waitFor(() => expect(output.probe().filter((l) => l.kind === 'fetch').length).toBeGreaterThanOrEqual(2))

    expect(response.status).toBe(200)
    const { data: conversations } = await service.from('conversations').select('id').eq('channel_id', channelId).returns<{ id: string }[]>()
    const { data: rows } = await service.from('messages').select('role, content').eq('conversation_id', conversations![0].id).order('seq', { ascending: true }).returns<{ role: string; content: string }[]>()
    expect(rows!.map((r) => r.content)).toContain(ATTACHMENT_VOICE_OFF_AR)
    expect(output.all()).not.toContain(TOKEN)
    expect(output.all()).not.toContain(MEDIA_ID)
  })
})
