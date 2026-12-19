import { createHmac } from 'node:crypto'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POST } from '../../app/api/webhook/meta/route'
import { IMAGE_DESCRIPTION_INSTRUCTION, IMAGE_DOCUMENT_INSTRUCTION, MAX_IMAGE_READS_PER_HOUR } from '@/lib/ai/image-read'
import { ATTACHMENT_NOT_SEEN_AR } from '@/lib/ai/prompts-ar'
import { ATTACHMENT_IMAGE_AR, IMAGE_TOO_LARGE_AR, IMAGE_UNREADABLE_AR, MEDICAL_IMAGE_ACK_AR, WHATSAPP_PLACEHOLDER_AR } from '@/lib/meta/whatsapp-notices-ar'
import { flushAfter, geminiCalls, graphCalls, mockGemini, mockGraph, seedClient, serviceClient, type GeminiCall } from '../harness/helpers'
import { analyseTranscript, botReply } from '../leads/webhook'

/**
 * AN IMAGE, FOR A CLIENT WHO HAS SWITCHED IMAGES ON (19 December 2026). Off
 * (the default), an image is answered and marked exactly as before and
 * nothing is fetched or sent to the provider. On, it is fetched, read once
 * and dropped, and what happens next is the category's: described and
 * answered, a document the team checks, a medical image nobody describes, or
 * the strict rule. The provider is a stand-in here: every image in this file
 * is a few bytes built in the test, never a real one.
 */

const reading = vi.hoisted(() => ({ answer: null as unknown, fail: false, calls: [] as { bytes: number; mimeType: string; detail: string; operation: string | undefined }[] }))

vi.mock('@/lib/ai/provider', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/ai/provider')>()
  const { recordAiUsage } = await import('@/lib/ai/usage')
  return {
    ...real,
    canReadImages: () => true,
    readImageJson: async (request: Parameters<typeof real.readImageJson>[0]) => {
      reading.calls.push({ bytes: request.image.bytes.length, mimeType: request.image.mimeType, detail: request.detail, operation: request.usage?.operation })
      const tokens = { promptTokens: 900, completionTokens: 40, totalTokens: 940 }
      // As the real one does: the call is billed whatever it answers
      await recordAiUsage(request.usage, 'test-image-model', tokens)
      if (reading.fail) throw new Error('the provider failed')
      return { json: reading.answer, tokens, model: 'test-image-model' }
    },
  }
})

const APP_SECRET = 'app-secret-for-tests'
const TOKEN = 'EAAG-page-token-never-logged'
const PSID = '7431122334455111'
const IMAGE_URL = 'https://lookaside.fbsbx.com/attachments/never-logged.jpg?sig=never-logged'
const SUMMARY = 'SUMMARY-OF-THE-TEST-IMAGE'
const TEXT = 'TEXT-READ-FROM-THE-TEST-IMAGE 01055555555'
const REPLY = 'أهلاً بيك، تحت أمرك'

beforeEach(() => {
  reading.answer = null
  reading.fail = false
  reading.calls.length = 0
  vi.stubEnv('META_VERIFY_TOKEN', 'verify-token-for-tests')
  vi.stubEnv('META_APP_SECRET', APP_SECRET)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const jpeg = (size = 64) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(size)])
const pdf = () => Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(100)])
const file = (bytes: Buffer, headers: Record<string, string> = {}) => new Response(new Uint8Array(bytes), { headers })

function models() {
  mockGemini((call: GeminiCall) => {
    if (call.kind === 'embedding') return Response.json({ error: { message: 'no embeddings in tests' } }, { status: 503 })
    if (call.kind === 'analysis') return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(analyseTranscript(call)) }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } })
    return botReply(REPLY, null, null)
  })
}
/** Graph: sends are accepted, and the image's URL is downloaded */
function graph(download: () => Response = () => file(jpeg())) {
  mockGraph((call) => (call.url.endsWith('/messages') ? Response.json({ recipient_id: PSID, message_id: `m_OUT_${crypto.randomUUID()}` }) : download()))
}

async function livePage({ images = true } = {}) {
  const seeded = await seedClient()
  const service = serviceClient()
  const pageId = `PAGE-${crypto.randomUUID()}`
  const { data: channel, error } = await service.from('channels').insert({ client_id: seeded.clientId, type: 'facebook', name: 'Messenger', external_id: pageId }).select('id').single<{ id: string }>()
  if (error) throw error
  const { error: secretError } = await service.from('channel_secrets').insert({ channel_id: channel.id, access_token: TOKEN })
  if (secretError) throw secretError
  if (images) {
    const { error: switchError } = await service.from('bot_settings').update({ understand_images: true }).eq('client_id', seeded.clientId)
    if (switchError) throw switchError
  }
  return { ...seeded, service, pageId, channelId: channel.id }
}

async function deliver(pageId: string, message: Record<string, unknown>) {
  const body = JSON.stringify({ object: 'page', entry: [{ id: pageId, time: 1792569600000, messaging: [{ sender: { id: PSID }, recipient: { id: pageId }, timestamp: 1792569600000, message: { mid: `m_${crypto.randomUUID()}`, ...message } }] }] })
  const response = await POST(
    new NextRequest('https://app.mudrik-ai.com/api/webhook/meta', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}` },
      body,
    })
  )
  await flushAfter()
  return response
}
const image = (extra: Record<string, unknown> = {}) => ({ attachments: [{ type: 'image', payload: { url: IMAGE_URL } }], ...extra })

type Db = ReturnType<typeof serviceClient>
async function state(service: Db, channelId: string) {
  const { data: conversations } = await service.from('conversations').select('id, needs_human_reason').eq('channel_id', channelId).returns<{ id: string; needs_human_reason: string | null }[]>()
  const conversation = conversations![0]
  const { data: rows } = await service.from('messages').select('role, content, metadata').eq('conversation_id', conversation.id).order('seq', { ascending: true }).returns<{ role: string; content: string; metadata: Record<string, unknown> | null }[]>()
  return { conversation, rows: rows ?? [], user: (rows ?? []).filter((r) => r.role === 'user'), said: (rows ?? []).filter((r) => r.role === 'assistant').map((r) => r.content) }
}
const replyCalls = () => geminiCalls.filter((call) => call.kind === 'reply')
const promptOf = (call: GeminiCall) => (call.body.systemInstruction as { parts: { text: string }[] }).parts[0].text
const downloads = () => graphCalls.filter((call) => !call.url.endsWith('/messages'))
function consoleOutput() {
  const spies = (['info', 'warn', 'error', 'log'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}))
  return () => JSON.stringify(spies.flatMap((spy) => spy.mock.calls))
}

describe('with the switch off (the default)', () => {
  it('an image is answered and marked exactly as before: nothing is fetched, nothing is read', async () => {
    const { service, channelId, pageId } = await livePage({ images: false })
    consoleOutput()
    models()
    graph()
    reading.answer = { category: 'text_or_screenshot', summary: SUMMARY, text: TEXT }

    await deliver(pageId, image())

    const { conversation, user, said } = await state(service, channelId)
    expect(user.map((r) => [r.content, r.metadata])).toEqual([[WHATSAPP_PLACEHOLDER_AR.image, { messenger_type: 'image', placeholder: true }]])
    expect(said).toEqual([ATTACHMENT_IMAGE_AR])
    expect(conversation.needs_human_reason).toBe('media_failed')
    expect(reading.calls).toHaveLength(0)
    expect(downloads()).toHaveLength(0)
    expect(replyCalls()).toHaveLength(0)
  })
})

describe('with the switch on', () => {
  it('a text or screenshot image: its description is kept on the row and the reply model answers with it; the lead analysis never reads it', async () => {
    const { service, channelId, pageId, clientId } = await livePage()
    const output = consoleOutput()
    models()
    graph()
    reading.answer = { category: 'text_or_screenshot', summary: SUMMARY, text: TEXT }

    await deliver(pageId, image())

    const { conversation, user, said } = await state(service, channelId)
    expect(user).toHaveLength(1)
    expect(user[0].content).toBe(WHATSAPP_PLACEHOLDER_AR.image)
    expect(user[0].metadata).toEqual({ messenger_type: 'image', placeholder: true, image: { read: true, category: 'text_or_screenshot', summary: SUMMARY, text: TEXT } })
    expect(said).toEqual([REPLY])
    expect(conversation.needs_human_reason).toBeNull()

    // One read: these bytes, as a JPEG, billed as image_read and as nothing else
    expect(reading.calls).toEqual([{ bytes: 68, mimeType: 'image/jpeg', detail: 'high', operation: 'image_read' }])
    const { data: usage } = await service.from('ai_usage').select('operation').eq('client_id', clientId).eq('operation', 'image_read')
    expect(usage).toHaveLength(1)

    // The reply model: the owner's instruction, and the description under the placeholder
    expect(replyCalls()).toHaveLength(1)
    expect(promptOf(replyCalls()[0])).toContain(IMAGE_DESCRIPTION_INSTRUCTION)
    const contents = JSON.stringify(replyCalls()[0].body.contents)
    expect(contents).toContain(SUMMARY)
    expect(contents).toContain('TEXT-READ-FROM-THE-TEST-IMAGE')
    // The analysis reads what the customer wrote: text off a screenshot is not that
    for (const call of geminiCalls.filter((c) => c.kind === 'analysis')) expect(JSON.stringify(call.body)).not.toContain('TEXT-READ-FROM-THE-TEST-IMAGE')
    // And no lead took the number written in the image
    const { data: leads } = await service.from('leads').select('phone').eq('client_id', clientId)
    expect((leads ?? []).filter((lead) => lead.phone)).toEqual([])

    // Nothing of the image in the log: not where it was, not what it said
    const logged = output()
    for (const secret of ['never-logged', TOKEN, SUMMARY, 'TEXT-READ-FROM-THE-TEST-IMAGE']) expect(logged).not.toContain(secret)
  })

  it('a document or a receipt: only the category is kept, the reply model is told one arrived and nothing of what it says, and the team is asked to look', async () => {
    const { service, channelId, pageId } = await livePage()
    consoleOutput()
    models()
    graph()
    reading.answer = { category: 'document_or_payment', summary: SUMMARY, text: TEXT }

    await deliver(pageId, image())

    const { conversation, user, said } = await state(service, channelId)
    expect(user[0].metadata).toEqual({ messenger_type: 'image', placeholder: true, image: { read: true, category: 'document_or_payment' } })
    expect(said).toEqual([REPLY])
    expect(conversation.needs_human_reason).toBe('media_failed')
    expect(promptOf(replyCalls()[0])).toContain(IMAGE_DOCUMENT_INSTRUCTION)
    expect(promptOf(replyCalls()[0])).not.toContain(IMAGE_DESCRIPTION_INSTRUCTION)
    expect(JSON.stringify(replyCalls()[0].body)).not.toContain('TEXT-READ-FROM-THE-TEST-IMAGE')
    expect(JSON.stringify(replyCalls()[0].body)).not.toContain(SUMMARY)
  })

  it('a medical image: nothing of it is kept but the category, the fixed acknowledgement is sent, the reply model is not called, and it is marked', async () => {
    const { service, channelId, pageId } = await livePage()
    const output = consoleOutput()
    models()
    graph()
    // The model described it anyway: code drops that
    reading.answer = { category: 'medical', summary: SUMMARY, text: TEXT }

    await deliver(pageId, image())

    const { conversation, rows, user, said } = await state(service, channelId)
    expect(user[0].metadata).toEqual({ messenger_type: 'image', placeholder: true, image: { read: true, category: 'medical' } })
    expect(said).toEqual([MEDICAL_IMAGE_ACK_AR])
    expect(conversation.needs_human_reason).toBe('medical_image')
    expect(replyCalls()).toHaveLength(0)
    expect(JSON.stringify(rows)).not.toContain(SUMMARY)
    expect(JSON.stringify(rows)).not.toContain('TEXT-READ-FROM-THE-TEST-IMAGE')
    expect(output()).not.toContain(SUMMARY)
  })

  it('a medical image with words: the words are answered as words that came with something unseen, and it is still marked', async () => {
    const { service, channelId, pageId } = await livePage()
    consoleOutput()
    models()
    graph()
    reading.answer = { category: 'medical', summary: SUMMARY, text: TEXT }

    await deliver(pageId, image({ text: 'عايز أحجز' }))

    const { conversation, user, said } = await state(service, channelId)
    expect(user[0].content).toBe('عايز أحجز')
    expect(user[0].metadata).toEqual({ messenger_type: 'image', image: { read: true, category: 'medical' } })
    expect(said).not.toContain(MEDICAL_IMAGE_ACK_AR)
    expect(conversation.needs_human_reason).toBe('medical_image')
    expect(promptOf(replyCalls()[0])).toContain(ATTACHMENT_NOT_SEEN_AR)
    expect(JSON.stringify(replyCalls()[0].body)).not.toContain(SUMMARY)
  })

  it.each(['product_or_place', 'other'])('the strict rule, for every client: %s keeps the category alone, sends what was sent before, and is marked', async (category) => {
    const { service, channelId, pageId } = await livePage()
    consoleOutput()
    models()
    graph()
    reading.answer = { category, summary: SUMMARY, text: TEXT }

    await deliver(pageId, image())

    const { conversation, user, said } = await state(service, channelId)
    expect(user[0].metadata).toEqual({ messenger_type: 'image', placeholder: true, image: { read: true, category } })
    expect(said).toEqual([ATTACHMENT_IMAGE_AR])
    expect(conversation.needs_human_reason).toBe('media_failed')
    expect(replyCalls()).toHaveLength(0)
  })

  it('words with a screenshot: the words are answered with the description in context, and nobody is asked to look', async () => {
    const { service, channelId, pageId } = await livePage()
    consoleOutput()
    models()
    graph()
    reading.answer = { category: 'text_or_screenshot', summary: SUMMARY, text: TEXT }

    await deliver(pageId, image({ text: 'العرض ده لسه موجود؟' }))

    const { conversation, said } = await state(service, channelId)
    expect(said).toEqual([REPLY])
    expect(conversation.needs_human_reason).toBeNull()
    expect(promptOf(replyCalls()[0])).toContain(IMAGE_DESCRIPTION_INSTRUCTION)
    expect(promptOf(replyCalls()[0])).not.toContain(ATTACHMENT_NOT_SEEN_AR)
    expect(JSON.stringify(replyCalls()[0].body.contents)).toContain(SUMMARY)
  })
})

describe('the limits', () => {
  it('over 5 MB: the customer is asked for a smaller one, nothing is read, nobody is flagged', async () => {
    const { service, channelId, pageId } = await livePage()
    consoleOutput()
    models()
    graph(() => file(jpeg(), { 'content-length': String(6_000_000) }))

    await deliver(pageId, image())

    const { conversation, user, said } = await state(service, channelId)
    expect(said).toEqual([IMAGE_TOO_LARGE_AR])
    expect(user[0].metadata).toMatchObject({ image: { read: false, failed: 'too_large' } })
    expect(conversation.needs_human_reason).toBeNull()
    expect(reading.calls).toHaveLength(0)
  })

  it('not an image by its own bytes: the customer is asked to send it again', async () => {
    const { service, channelId, pageId } = await livePage()
    consoleOutput()
    models()
    graph(() => file(pdf()))

    await deliver(pageId, image())

    const { conversation, said } = await state(service, channelId)
    expect(said).toEqual([IMAGE_UNREADABLE_AR])
    expect(conversation.needs_human_reason).toBeNull()
    expect(reading.calls).toHaveLength(0)
  })

  it('any other failure (the provider fails, Meta refuses the download): what was sent before, and the mark', async () => {
    const failing = await livePage()
    consoleOutput()
    models()
    graph()
    reading.fail = true
    await deliver(failing.pageId, image())
    const first = await state(failing.service, failing.channelId)
    expect(first.said).toEqual([ATTACHMENT_IMAGE_AR])
    expect(first.user[0].metadata).toMatchObject({ image: { read: false, failed: 'failed' } })
    expect(first.conversation.needs_human_reason).toBe('media_failed')
    expect(reading.calls).toHaveLength(1)

    reading.fail = false
    reading.calls.length = 0
    const refused = await livePage()
    graph(() => new Response('no', { status: 404 }))
    await deliver(refused.pageId, image())
    const second = await state(refused.service, refused.channelId)
    expect(second.said).toEqual([ATTACHMENT_IMAGE_AR])
    expect(second.conversation.needs_human_reason).toBe('media_failed')
    expect(reading.calls).toHaveLength(0)
  })

  it('six reads per conversation per hour: the seventh image is not read', async () => {
    const { pageId } = await livePage()
    consoleOutput()
    models()
    graph()
    reading.answer = { category: 'other', summary: '', text: '' }

    for (let i = 0; i < MAX_IMAGE_READS_PER_HOUR + 1; i += 1) await deliver(pageId, image())

    expect(reading.calls).toHaveLength(MAX_IMAGE_READS_PER_HOUR)
  })

  it('only the first image of a message is read', async () => {
    const { pageId } = await livePage()
    consoleOutput()
    models()
    graph()
    reading.answer = { category: 'other', summary: '', text: '' }

    await deliver(pageId, { attachments: [{ type: 'image', payload: { url: IMAGE_URL } }, { type: 'image', payload: { url: IMAGE_URL } }] })

    expect(reading.calls).toHaveLength(1)
    expect(downloads()).toHaveLength(1)
  })

  it('a person has the conversation: the image is not read, they can look', async () => {
    const { service, channelId, pageId } = await livePage()
    consoleOutput()
    models()
    graph()
    reading.answer = { category: 'text_or_screenshot', summary: SUMMARY, text: TEXT }
    await deliver(pageId, { text: 'مرحبا' })
    const { conversation } = await state(service, channelId)
    await service.from('conversations').update({ auto_reply_enabled: false }).eq('id', conversation.id)

    await deliver(pageId, image())

    expect(reading.calls).toHaveLength(0)
    expect((await state(service, channelId)).user.at(-1)!.metadata).toEqual({ messenger_type: 'image', placeholder: true })
  })

  it('a sticker or a like is never read', async () => {
    const { pageId } = await livePage()
    consoleOutput()
    models()
    graph()
    await deliver(pageId, { attachments: [{ type: 'image', payload: { url: IMAGE_URL, sticker_id: 369239263222822 } }] })
    expect(reading.calls).toHaveLength(0)
    expect(downloads()).toHaveLength(0)
  })
})
