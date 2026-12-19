import { createHmac } from 'node:crypto'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POST } from '../../app/api/webhook/meta/route'
import { ATTACHMENT_NOT_SEEN_AR, VOICE_TRANSCRIPT_AR } from '@/lib/ai/prompts-ar'
import {
  AUDIO_TOO_LONG_AR,
  MEDIA_FETCH_FAILED_AR,
  TRANSCRIPTION_FAILED_AR,
  WHATSAPP_HANDOFF_AR,
  WHATSAPP_PLACEHOLDER_AR,
  ATTACHMENT_VOICE_OFF_AR,
} from '@/lib/meta/whatsapp-notices-ar'
import { flushAfter, graphCalls, mockGemini, mockGraph, mockTranscription, seedClient, serviceClient, transcriptionAnswer, transcriptionCalls, type GeminiCall } from '../harness/helpers'
import { analyseTranscript, botReply } from '../leads/webhook'

/**
 * A VOICE NOTE, FOR A CLIENT WHO HAS SWITCHED VOICE ON. Off (the default), a
 * voice note is stored as a placeholder and answered "text only", exactly as
 * before, and nothing is fetched or sent to OpenAI. On, it is fetched,
 * transcribed, dropped, and the transcript is answered as typed words are,
 * with the differences that matter: code saves no phone number or name from
 * it, the model is told to say any number, date, day or name back, and lead
 * detection takes none of them from it until they were confirmed. When it
 * cannot be read the customer always gets a reply of its own.
 */

const APP_SECRET = 'app-secret-for-tests'
const TOKEN = 'EAAG-test-token-never-logged'
const SENDER = '201001234567'
const MEDIA_ID = 'MEDIA-ID-never-logged'
const MEDIA_URL = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=never-logged'
const TRANSCRIPT = 'السلام عليكم بس عن الأسعار'
const REPLY = 'أهلاً بيك، تحت أمرك'

beforeEach(() => {
  vi.stubEnv('META_VERIFY_TOKEN', 'verify-token-for-tests')
  vi.stubEnv('META_APP_SECRET', APP_SECRET)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

// --- the voice note, built byte by byte -------------------------------------------------------

function oggPage(granule: number, flags: number, payload: Buffer) {
  const header = Buffer.alloc(27)
  header.write('OggS', 0, 'latin1')
  header[5] = flags
  header.writeUInt32LE(granule % 2 ** 32, 6)
  header.writeUInt32LE(Math.floor(granule / 2 ** 32), 10)
  header[26] = 1
  return Buffer.concat([header, Buffer.from([payload.length]), payload])
}
/** Opus in Ogg lasting `seconds`: what a WhatsApp voice note is */
function opus(seconds: number) {
  const head = Buffer.alloc(19)
  head.write('OpusHead', 0, 'latin1')
  head[8] = 1
  head[9] = 1
  head.writeUInt16LE(312, 10)
  return Buffer.concat([oggPage(0, 2, head), oggPage(312 + seconds * 48_000, 4, Buffer.alloc(40))])
}
/** A voice note whose container nobody reads the length of (an mp3 with an ID3 tag) */
const unreadableLength = () => Buffer.concat([Buffer.from('ID3'), Buffer.alloc(300)])
const pdf = () => Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(100)])

const file = (bytes: Buffer, headers: Record<string, string> = {}) => new Response(new Uint8Array(bytes), { headers })

// --- the harness --------------------------------------------------------------------------------

function models(reply: (call: GeminiCall) => Response) {
  mockGemini((call) => {
    if (call.kind === 'embedding') return Response.json({ error: { message: 'no embeddings in tests' } }, { status: 503 })
    return call.kind === 'analysis' ? geminiAnalysis(call) : reply(call)
  })
}
const geminiAnalysis = (call: GeminiCall) =>
  Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(analyseTranscript(call)) }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } })

const accepted = () => Response.json({ messaging_product: 'whatsapp', messages: [{ id: `wamid.OUT.${crypto.randomUUID()}` }] })

type Download = () => Response
/** Graph: sends are accepted, the media id is exchanged for a URL, the URL is downloaded */
function graphWith(download: Download, lookup: () => Response = () => Response.json({ url: MEDIA_URL, mime_type: 'audio/ogg', id: MEDIA_ID })) {
  mockGraph((call) => {
    if (call.url.endsWith('/messages')) return accepted()
    if (call.url.startsWith('https://graph.facebook.com/')) return lookup()
    return download()
  })
}

async function liveChannel({ voice = true } = {}) {
  const seeded = await seedClient()
  const service = serviceClient()
  const phoneNumberId = `PN-${crypto.randomUUID()}`
  const { data: channel, error } = await service.from('channels').insert({ client_id: seeded.clientId, type: 'whatsapp', name: 'WhatsApp', external_id: phoneNumberId }).select('id').single<{ id: string }>()
  if (error) throw error
  const { error: secretError } = await service.from('channel_secrets').insert({ channel_id: channel.id, access_token: TOKEN })
  if (secretError) throw secretError
  if (voice) {
    const { error: switchError } = await service.from('bot_settings').update({ understand_voice: true }).eq('client_id', seeded.clientId)
    if (switchError) throw switchError
  }
  return { ...seeded, service, phoneNumberId, channelId: channel.id }
}

const voiceNote = { type: 'audio', audio: { id: MEDIA_ID, mime_type: 'audio/ogg; codecs=opus', sha256: 'x', voice: true } }

async function deliver(phoneNumberId: string, message: Record<string, unknown>) {
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ id: 'WABA-1', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '15550001111', phone_number_id: phoneNumberId }, contacts: [{ profile: { name: 'Sara Ahmed' }, wa_id: SENDER }], messages: [{ from: SENDER, id: `wamid.${crypto.randomUUID()}`, timestamp: '1792569600', ...message }] } }] }],
  })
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
const deliverText = (phoneNumberId: string, text: string) => deliver(phoneNumberId, { type: 'text', text: { body: text } })

function consoleOutput() {
  const spies = (['info', 'warn', 'error', 'log'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}))
  return () => JSON.stringify(spies.flatMap((spy) => spy.mock.calls))
}

type Db = ReturnType<typeof serviceClient>
async function conversationOf(service: Db, channelId: string) {
  const { data } = await service.from('conversations').select('id, auto_reply_enabled, needs_human_reason').eq('channel_id', channelId).returns<{ id: string; auto_reply_enabled: boolean; needs_human_reason: string | null }[]>()
  return data![0]
}
async function messagesOf(service: Db, conversationId: string) {
  const { data } = await service.from('messages').select('role, content, metadata').eq('conversation_id', conversationId).order('seq', { ascending: true }).returns<{ role: string; content: string; metadata: Record<string, unknown> | null }[]>()
  return data ?? []
}
const sentTexts = () => graphCalls.filter((c) => c.url.endsWith('/messages')).map((c) => (c.body.text as { body: string }).body)
const systemPrompt = (call: GeminiCall) => (call.body.systemInstruction as { parts: { text: string }[] }).parts[0].text

// --- off ----------------------------------------------------------------------------------------

describe('with the switch off (the default)', () => {
  it('a voice note is stored as a placeholder, answered with the voice fallback and marked for a person, and nothing is fetched or transcribed', async () => {
    const { service, channelId, phoneNumberId } = await liveChannel({ voice: false })
    consoleOutput()
    models(() => botReply(REPLY, null, null))
    graphWith(() => file(opus(5)))
    mockTranscription(() => transcriptionAnswer(TRANSCRIPT))

    await deliver(phoneNumberId, voiceNote)

    const conversation = await conversationOf(service, channelId)
    const rows = await messagesOf(service, conversation.id)
    expect(rows.map((r) => r.content)).toEqual([WHATSAPP_PLACEHOLDER_AR.voice, ATTACHMENT_VOICE_OFF_AR])
    expect(rows[0].metadata).toMatchObject({ whatsapp_type: 'audio', placeholder: true })
    expect(graphCalls.filter((c) => !c.url.endsWith('/messages'))).toHaveLength(0)
    expect(transcriptionCalls).toHaveLength(0)
    // Nobody was alerted before 19 December 2026: now a person is asked to listen, and the bot stays on
    expect(conversation.needs_human_reason).toBe('media_failed')
  })
})

// --- on, and read -------------------------------------------------------------------------------

describe('with the switch on', () => {
  it('fetches the note, transcribes it, stores the words and not the audio, answers them, and records the seconds billed', async () => {
    const { service, channelId, phoneNumberId, clientId } = await liveChannel()
    const output = consoleOutput()
    const prompts: string[] = []
    models((call) => {
      prompts.push(systemPrompt(call))
      return botReply(REPLY, null, null)
    })
    graphWith(() => file(opus(6)))
    mockTranscription(() => transcriptionAnswer(TRANSCRIPT, 6))

    await deliver(phoneNumberId, voiceNote)

    const conversation = await conversationOf(service, channelId)
    const rows = await messagesOf(service, conversation.id)
    expect(rows.map((r) => [r.role, r.content])).toEqual([['user', TRANSCRIPT], ['assistant', REPLY]])
    expect(rows[0].metadata).toEqual({ whatsapp_type: 'audio', transcript: true, voice: true, seconds: 6, languages: ['ar'] })
    expect(rows[0].metadata).not.toHaveProperty('placeholder')
    // The words went out as the answer, to the sender
    expect(sentTexts()).toEqual([REPLY])
    // The model was told it is a transcript that may be wrong
    expect(prompts[0]).toContain(VOICE_TRANSCRIPT_AR)
    // The file went to OpenAI as what its bytes are, and the token to Meta's host only
    expect(transcriptionCalls[0].file).toMatchObject({ name: 'voice.ogg', type: 'audio/ogg' })
    // Billed by the minute, from the seconds the API returned
    const { data: usage } = await service.from('ai_usage').select('operation, model, duration_seconds, estimated_cost_usd, prompt_tokens, conversation_id').eq('client_id', clientId).eq('operation', 'transcription').returns<{ operation: string; model: string; duration_seconds: number; estimated_cost_usd: number; prompt_tokens: number; conversation_id: string }[]>()
    expect(usage).toHaveLength(1)
    expect(usage![0]).toMatchObject({ model: 'gpt-transcribe', conversation_id: conversation.id, prompt_tokens: 0 })
    expect(Number(usage![0].duration_seconds)).toBe(6)
    expect(Number(usage![0].estimated_cost_usd)).toBeCloseTo(0.00045, 6)
    // Nothing of the audio, the transcript, the media id or the token in the log
    const logged = output()
    for (const secret of [TRANSCRIPT, MEDIA_ID, TOKEN, 'never-logged']) expect(logged).not.toContain(secret)
  })

  it('a later typed message is still told the earlier one was a transcript', async () => {
    const { phoneNumberId } = await liveChannel()
    consoleOutput()
    const prompts: string[] = []
    models((call) => {
      prompts.push(systemPrompt(call))
      return botReply(REPLY, null, null)
    })
    graphWith(() => file(opus(4)))
    mockTranscription(() => transcriptionAnswer(TRANSCRIPT, 4))

    await deliver(phoneNumberId, voiceNote)
    await deliverText(phoneNumberId, 'تمام')

    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain(VOICE_TRANSCRIPT_AR)
  })

  it('a typed message alone never carries the instruction', async () => {
    const { phoneNumberId } = await liveChannel()
    consoleOutput()
    const prompts: string[] = []
    models((call) => {
      prompts.push(systemPrompt(call))
      return botReply(REPLY, null, null)
    })
    graphWith(() => file(opus(4)))
    await deliverText(phoneNumberId, 'مرحبا')
    expect(prompts[0]).not.toContain(VOICE_TRANSCRIPT_AR)
    expect(prompts[0]).not.toContain(ATTACHMENT_NOT_SEEN_AR)
  })

  it('a phone number in the transcript is NOT saved by code, where the same digits typed are', async () => {
    const { service, channelId, phoneNumberId, clientId } = await liveChannel()
    consoleOutput()
    models(() => botReply(REPLY, null, null))
    graphWith(() => file(opus(6)))
    mockTranscription(() => transcriptionAnswer('رقمي زيرو واحد زيرو 01012345678', 6))

    await deliver(phoneNumberId, voiceNote)
    const { data: afterVoice } = await service.from('leads').select('phone').eq('client_id', clientId).returns<{ phone: string | null }[]>()
    expect((afterVoice ?? []).filter((l) => l.phone)).toHaveLength(0)

    // Typed, the same digits are the customer's own and are saved at once
    await deliverText(phoneNumberId, 'رقمي 01012345678')
    const { data: afterTyped } = await service.from('leads').select('phone').eq('client_id', clientId).returns<{ phone: string | null }[]>()
    expect((afterTyped ?? []).filter((l) => l.phone)).toHaveLength(1)
    const conversation = await conversationOf(service, channelId)
    expect(conversation).toBeTruthy()
  })

  it('lead detection reads the transcript as a transcript: marked, so its details count only once confirmed', async () => {
    const { phoneNumberId } = await liveChannel()
    consoleOutput()
    const analyses: GeminiCall[] = []
    mockGemini((call) => {
      if (call.kind === 'embedding') return Response.json({ error: { message: 'no embeddings in tests' } }, { status: 503 })
      if (call.kind === 'analysis') {
        analyses.push(call)
        return geminiAnalysis(call)
      }
      return botReply(REPLY, null, null)
    })
    graphWith(() => file(opus(6)))
    mockTranscription(() => transcriptionAnswer(TRANSCRIPT, 6))

    await deliver(phoneNumberId, voiceNote)

    await vi.waitFor(() => expect(analyses.length).toBeGreaterThan(0))
    const prompt = JSON.stringify(analyses[0].body)
    expect(prompt).toContain(`Visitor (voice transcript): ${TRANSCRIPT}`)
    expect(prompt).toContain('ONLY when a later assistant message read that same value back')
  })

  it('while a person has the conversation the words are kept for them and the bot does not answer: the handoff notice only, as for typed words', async () => {
    const { service, channelId, phoneNumberId } = await liveChannel()
    consoleOutput()
    models(() => botReply(REPLY, null, null))
    graphWith(() => file(opus(5)))
    mockTranscription(() => transcriptionAnswer(TRANSCRIPT, 5))
    await deliverText(phoneNumberId, 'مرحبا')
    const conversation = await conversationOf(service, channelId)
    await service.from('conversations').update({ auto_reply_enabled: false }).eq('id', conversation.id)
    graphCalls.length = 0

    await deliver(phoneNumberId, voiceNote)

    const rows = await messagesOf(service, conversation.id)
    expect(rows.find((r) => r.role === 'user' && r.content === TRANSCRIPT)?.metadata).toMatchObject({ transcript: true })
    expect(sentTexts()).toEqual([WHATSAPP_HANDOFF_AR])
  })
})

// --- on, and not read ---------------------------------------------------------------------------

describe('a voice note that cannot be read is always answered', () => {
  it('Meta will not hand it over: the fetch-failed reply, the conversation marked media_failed, and the bot still answers what is typed next', async () => {
    const { service, channelId, phoneNumberId } = await liveChannel()
    consoleOutput()
    models(() => botReply(REPLY, null, null))
    graphWith(() => file(opus(5)), () => Response.json({ error: { message: 'no', code: 100 } }, { status: 400 }))
    mockTranscription(() => transcriptionAnswer(TRANSCRIPT))

    await deliver(phoneNumberId, voiceNote)

    const conversation = await conversationOf(service, channelId)
    expect(sentTexts()).toEqual([MEDIA_FETCH_FAILED_AR])
    expect(conversation.needs_human_reason).toBe('media_failed')
    expect(conversation.auto_reply_enabled).toBe(true)
    expect((await messagesOf(service, conversation.id))[0].metadata).toMatchObject({ placeholder: true, voice_failed: 'fetch_failed' })
    expect(transcriptionCalls).toHaveLength(0)

    // The mark is a flag, not a takeover
    await deliverText(phoneNumberId, 'كم سعر الكشف؟')
    expect(sentTexts().at(-1)).toBe(REPLY)
  })

  it('the transcription itself fails: the same reply and the same mark', async () => {
    const { service, channelId, phoneNumberId } = await liveChannel()
    consoleOutput()
    models(() => botReply(REPLY, null, null))
    graphWith(() => file(opus(5)))
    mockTranscription(() => Response.json({ error: { message: 'bad file' } }, { status: 400 }))

    await deliver(phoneNumberId, voiceNote)

    expect(sentTexts()).toEqual([MEDIA_FETCH_FAILED_AR])
    expect((await conversationOf(service, channelId)).needs_human_reason).toBe('media_failed')
  })

  it('a note over three minutes is answered "too long" without a transcription, and not marked', async () => {
    const { service, channelId, phoneNumberId } = await liveChannel()
    consoleOutput()
    models(() => botReply(REPLY, null, null))
    graphWith(() => file(opus(200)))
    mockTranscription(() => transcriptionAnswer(TRANSCRIPT))

    await deliver(phoneNumberId, voiceNote)

    expect(sentTexts()).toEqual([AUDIO_TOO_LONG_AR])
    expect(transcriptionCalls).toHaveLength(0)
    expect((await conversationOf(service, channelId)).needs_human_reason).toBeNull()
  })

  it('a file over the byte ceiling is answered "too long" and never read', async () => {
    const { phoneNumberId } = await liveChannel()
    consoleOutput()
    models(() => botReply(REPLY, null, null))
    graphWith(() => new Response(new Uint8Array(opus(5)), { headers: { 'content-length': String(1_500_001) } }))
    mockTranscription(() => transcriptionAnswer(TRANSCRIPT))
    await deliver(phoneNumberId, voiceNote)
    expect(sentTexts()).toEqual([AUDIO_TOO_LONG_AR])
    expect(transcriptionCalls).toHaveLength(0)
  })

  it('a length that cannot be read is NOT refused: it is sent, and the cap is applied to the seconds the API returns', async () => {
    const { service, channelId, phoneNumberId, clientId } = await liveChannel()
    consoleOutput()
    models(() => botReply(REPLY, null, null))
    graphWith(() => file(unreadableLength()), () => Response.json({ url: MEDIA_URL, mime_type: 'audio/mpeg', id: MEDIA_ID }))

    // Within the cap: read as any other
    mockTranscription(() => transcriptionAnswer(TRANSCRIPT, 30))
    await deliver(phoneNumberId, voiceNote)
    expect(transcriptionCalls).toHaveLength(1)
    expect(sentTexts()).toEqual([REPLY])

    // Over it, by what the API says: too long, the words dropped, the seconds still billed
    mockTranscription(() => transcriptionAnswer('كلام طويل', 400))
    await deliver(phoneNumberId, voiceNote)
    expect(sentTexts().at(-1)).toBe(AUDIO_TOO_LONG_AR)
    const conversation = await conversationOf(service, channelId)
    expect((await messagesOf(service, conversation.id)).map((r) => r.content)).not.toContain('كلام طويل')
    const { data: usage } = await service.from('ai_usage').select('duration_seconds').eq('client_id', clientId).eq('operation', 'transcription').returns<{ duration_seconds: number }[]>()
    expect(usage!.map((u) => Number(u.duration_seconds)).sort((a, b) => a - b)).toEqual([30, 400])
  })

  it('nothing intelligible in it: the customer is asked to record it again, and the conversation is NOT marked (it is theirs to fix)', async () => {
    const { service, channelId, phoneNumberId } = await liveChannel()
    consoleOutput()
    models(() => botReply(REPLY, null, null))
    graphWith(() => file(opus(3)))
    mockTranscription(() => transcriptionAnswer('  ', 3))

    await deliver(phoneNumberId, voiceNote)

    expect(sentTexts()).toEqual([TRANSCRIPTION_FAILED_AR])
    const conversation = await conversationOf(service, channelId)
    expect(conversation.needs_human_reason).toBeNull()
    expect((await messagesOf(service, conversation.id))[0].content).toBe(WHATSAPP_PLACEHOLDER_AR.voice)
  })

  it('a file that is not audio gets the voice fallback', async () => {
    const { phoneNumberId } = await liveChannel()
    consoleOutput()
    models(() => botReply(REPLY, null, null))
    graphWith(() => file(pdf()))
    mockTranscription(() => transcriptionAnswer(TRANSCRIPT))
    await deliver(phoneNumberId, voiceNote)
    expect(sentTexts()).toEqual([ATTACHMENT_VOICE_OFF_AR])
    expect(transcriptionCalls).toHaveLength(0)
  })

  it('every failed note is answered: a second one in a row is not met with silence', async () => {
    const { phoneNumberId } = await liveChannel()
    consoleOutput()
    models(() => botReply(REPLY, null, null))
    graphWith(() => file(opus(3)))
    mockTranscription(() => transcriptionAnswer('', 3))
    await deliver(phoneNumberId, voiceNote)
    await deliver(phoneNumberId, voiceNote)
    expect(sentTexts()).toEqual([TRANSCRIPTION_FAILED_AR, TRANSCRIPTION_FAILED_AR])
  })

  it('while a person has the conversation a failure is not announced, and nothing is marked', async () => {
    const { service, channelId, phoneNumberId } = await liveChannel()
    consoleOutput()
    models(() => botReply(REPLY, null, null))
    graphWith(() => file(opus(5)), () => Response.json({ error: { message: 'no' } }, { status: 400 }))
    await deliverText(phoneNumberId, 'مرحبا')
    const conversation = await conversationOf(service, channelId)
    await service.from('conversations').update({ auto_reply_enabled: false }).eq('id', conversation.id)
    graphCalls.length = 0
    await deliver(phoneNumberId, voiceNote)
    expect(sentTexts()).toEqual([])
    expect((await conversationOf(service, channelId)).needs_human_reason).toBeNull()
  })
})

// --- words that came with something unread ------------------------------------------------------

describe('words that came with an attachment the assistant has not read', () => {
  it('the model is told it cannot see it: an image with a caption, whatever the switches', async () => {
    const { phoneNumberId } = await liveChannel({ voice: false })
    consoleOutput()
    const prompts: string[] = []
    models((call) => {
      prompts.push(systemPrompt(call))
      return botReply(REPLY, null, null)
    })
    graphWith(() => file(opus(3)))

    await deliver(phoneNumberId, { type: 'image', image: { id: 'IMG-1', mime_type: 'image/jpeg', caption: 'هل ده طبيعي؟' } })

    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain(ATTACHMENT_NOT_SEEN_AR)
    // The image was not fetched: the instruction is true
    expect(graphCalls.filter((c) => !c.url.endsWith('/messages'))).toHaveLength(0)
  })

  it('and a plain text message is not', async () => {
    const { phoneNumberId } = await liveChannel({ voice: false })
    consoleOutput()
    const prompts: string[] = []
    models((call) => {
      prompts.push(systemPrompt(call))
      return botReply(REPLY, null, null)
    })
    graphWith(() => file(opus(3)))
    await deliverText(phoneNumberId, 'مرحبا')
    expect(prompts[0]).not.toContain(ATTACHMENT_NOT_SEEN_AR)
  })
})

// --- Messenger ----------------------------------------------------------------------------------

describe('a Messenger voice clip', () => {
  it('is fetched from the URL it carries without the token, transcribed, and answered through Messenger’s send', async () => {
    const seeded = await seedClient()
    const service = serviceClient()
    const pageId = `PAGE-${crypto.randomUUID()}`
    const { data: channel, error } = await service.from('channels').insert({ client_id: seeded.clientId, type: 'facebook', name: 'Messenger', external_id: pageId }).select('id').single<{ id: string }>()
    if (error) throw error
    await service.from('channel_secrets').insert({ channel_id: channel.id, access_token: TOKEN })
    await service.from('bot_settings').update({ understand_voice: true }).eq('client_id', seeded.clientId)
    consoleOutput()
    models(() => botReply(REPLY, null, null))
    mockGraph((call) => (call.url.endsWith('/messages') ? Response.json({ recipient_id: 'PSID-1', message_id: `m_OUT_${crypto.randomUUID()}` }) : file(opus(5))))
    mockTranscription(() => transcriptionAnswer(TRANSCRIPT, 5))

    const body = JSON.stringify({ object: 'page', entry: [{ id: pageId, messaging: [{ sender: { id: 'PSID-1' }, recipient: { id: pageId }, timestamp: 1792569600000, message: { mid: `m_${crypto.randomUUID()}`, attachments: [{ type: 'audio', payload: { url: MEDIA_URL } }] } }] }] })
    const response = await POST(
      new NextRequest('https://app.mudrik-ai.com/api/webhook/meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}` },
        body,
      })
    )
    await flushAfter()

    expect(response.status).toBe(200)
    const conversation = await conversationOf(service, channel.id)
    expect((await messagesOf(service, conversation.id)).map((r) => [r.role, r.content])).toEqual([['user', TRANSCRIPT], ['assistant', REPLY]])
    const download = graphCalls.find((c) => c.url === MEDIA_URL)
    expect(download?.headers.authorization).toBeUndefined()
    const sent = graphCalls.find((c) => c.url.endsWith('/messages'))
    expect(JSON.stringify(sent?.body)).toContain(REPLY)
  })
})
