import { createHmac } from 'node:crypto'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POST } from '../../app/api/webhook/meta/route'
import { droppedMessagingEvents } from '@/lib/meta/webhook'
import { flushAfter, graphCalls, mockGemini, mockGraph, seedClient, serviceClient, type GeminiCall } from '../harness/helpers'
import { analyseTranscript, botReply } from '../leads/webhook'

/**
 * A HANDLER THAT THROWS (19 December 2026). Before: its claim stayed, so a
 * redelivery of the same message id was a duplicate and the message was lost.
 * Now the claim is given back when the handler had written and sent nothing
 * for that id, and kept once it had, so a redelivery never answers twice.
 *
 * The real handler runs; the failure is put around it: thrown before it is
 * called (nothing stored), or after it returned (stored and answered).
 */

const failure = vi.hoisted(() => ({ mode: 'none' as 'none' | 'before' | 'after' }))

vi.mock('@/lib/meta/inbound', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/meta/inbound')>()
  return {
    ...real,
    handleInboundMessengerEvent: async (args: Parameters<typeof real.handleInboundMessengerEvent>[0]) => {
      if (failure.mode === 'before') throw new Error('the database went away before anything was written')
      const result = await real.handleInboundMessengerEvent(args)
      if (failure.mode === 'after') throw new Error('something broke after the reply went out')
      return result
    },
  }
})

const APP_SECRET = 'app-secret-for-tests'
const PSID = '7431122334455999'

beforeEach(() => {
  failure.mode = 'none'
  vi.stubEnv('META_VERIFY_TOKEN', 'verify-token-for-tests')
  vi.stubEnv('META_APP_SECRET', APP_SECRET)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

function models() {
  mockGemini((call: GeminiCall) => {
    if (call.kind === 'embedding') return Response.json({ error: { message: 'no embeddings in tests' } }, { status: 503 })
    if (call.kind === 'analysis') return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(analyseTranscript(call)) }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } })
    return botReply('أهلاً بيك', null, null)
  })
}

async function livePage() {
  const seeded = await seedClient()
  const service = serviceClient()
  const pageId = `PAGE-${crypto.randomUUID()}`
  const { data: channel, error } = await service.from('channels').insert({ client_id: seeded.clientId, type: 'facebook', name: 'Messenger', external_id: pageId }).select('id').single<{ id: string }>()
  if (error) throw error
  const { error: secretError } = await service.from('channel_secrets').insert({ channel_id: channel.id, access_token: 'EAAG-token-never-logged' })
  if (secretError) throw secretError
  return { service, pageId, channelId: channel.id }
}

async function deliver(pageId: string, messaging: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
  const body = JSON.stringify({ object: 'page', entry: [{ id: pageId, time: 1792569600000, messaging, ...extra }] })
  const request = new NextRequest('https://app.mudrik-ai.com/api/webhook/meta', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}` },
    body,
  })
  const response = await POST(request)
  await flushAfter()
  return response
}

const text = (pageId: string, mid: string) => [{ sender: { id: PSID }, recipient: { id: pageId }, timestamp: 1792569600000, message: { mid, text: 'السلام عليكم' } }]

async function claim(service: ReturnType<typeof serviceClient>, mid: string) {
  const { data } = await service.from('processed_meta_messages').select('message_id, completed_at').eq('message_id', mid).returns<{ message_id: string; completed_at: string | null }[]>()
  return data ?? []
}

async function userRows(service: ReturnType<typeof serviceClient>, channelId: string) {
  const { data } = await service.from('messages').select('role, conversations!inner(channel_id)').eq('conversations.channel_id', channelId).eq('role', 'user').returns<{ role: string }[]>()
  return data ?? []
}

const sends = () => graphCalls.filter((call) => call.url.endsWith('/messages'))
const outcomes = (spy: { mock: { calls: unknown[][] } }, mid: string) =>
  spy.mock.calls.filter((call) => call[0] === '[webhook/meta]' && typeof call[1] === 'string').map((call) => (JSON.parse(call[1] as string) as { messages: Record<string, string> }).messages[mid])

describe('a handler that throws', () => {
  it('before anything was stored or sent: the claim is released, and the redelivery is answered', async () => {
    const { service, pageId, channelId } = await livePage()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    models()
    mockGraph(() => Response.json({ recipient_id: PSID, message_id: `m_OUT_${crypto.randomUUID()}` }))
    const mid = `m_${crypto.randomUUID()}`

    failure.mode = 'before'
    await deliver(pageId, text(pageId, mid))
    expect(outcomes(info, mid)).toEqual(['released'])
    expect(await claim(service, mid)).toEqual([])
    expect(await userRows(service, channelId)).toHaveLength(0)
    expect(sends()).toHaveLength(0)

    // Meta sends the same message again: it is new, stored once and answered once
    failure.mode = 'none'
    await deliver(pageId, text(pageId, mid))
    expect(outcomes(info, mid)).toEqual(['released', 'answered'])
    expect(await userRows(service, channelId)).toHaveLength(1)
    expect(sends()).toHaveLength(1)
    expect((await claim(service, mid))[0].completed_at).not.toBeNull()
  })

  it('after the message was stored and answered: the claim stays, and the redelivery is a duplicate, never a second reply', async () => {
    const { service, pageId, channelId } = await livePage()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    models()
    mockGraph(() => Response.json({ recipient_id: PSID, message_id: `m_OUT_${crypto.randomUUID()}` }))
    const mid = `m_${crypto.randomUUID()}`

    failure.mode = 'after'
    await deliver(pageId, text(pageId, mid))
    expect(outcomes(info, mid)).toEqual(['failed'])
    expect(await claim(service, mid)).toHaveLength(1)
    expect(await userRows(service, channelId)).toHaveLength(1)
    expect(sends()).toHaveLength(1)

    failure.mode = 'none'
    await deliver(pageId, text(pageId, mid))
    expect(outcomes(info, mid)).toEqual(['failed', 'duplicate'])
    expect(await userRows(service, channelId)).toHaveLength(1)
    expect(sends()).toHaveLength(1)
  })
})

describe('what the parser leaves out is logged, by reason and channel type alone', () => {
  const page = 'PAGE-1'
  const person = { sender: { id: 'PERSON-SECRET' }, recipient: { id: page }, timestamp: 1 }

  it('names each reason', () => {
    const payload = {
      object: 'instagram',
      entry: [
        {
          id: page,
          standby: [{ ...person, message: { mid: 'm_s', text: 'x' } }],
          messaging: [
            { ...person, pass_thread_control: { new_owner_app_id: 1 } },
            { ...person, postback: { payload: 'P' } },
            { ...person, referral: { source: 'ADS' } },
            { ...person, read: { mid: 'm_r' } },
            { ...person, message_edit: { mid: 'm_e', text: 'secret words' } },
            { ...person, optin: {} },
            { ...person, message: { mid: 'm_d', is_deleted: true } },
            { sender: { id: page }, recipient: { id: 'PERSON-SECRET' }, message: { mid: 'm_self', text: 'x' } },
            { ...person, message: { mid: 'm_ok', text: 'kept: parsed, so not a drop' } },
          ],
        },
      ],
    }
    expect(droppedMessagingEvents(payload)).toEqual(['standby', 'handover', 'postback', 'referral', 'read', 'edit', 'optin', 'unsend', 'self_sender'])
    expect(droppedMessagingEvents({ object: 'whatsapp_business_account', entry: [] })).toEqual([])
  })

  it('one line per drop, with no id and no text in it', async () => {
    const { pageId } = await livePage()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    models()
    mockGraph(() => Response.json({}))
    await deliver(pageId, [{ sender: { id: PSID }, recipient: { id: pageId }, timestamp: 1, postback: { payload: 'SECRET-PAYLOAD' } }], { standby: [{ sender: { id: PSID }, message: { mid: 'm_sb', text: 'standby words' } }] })
    const drops = info.mock.calls.filter((call) => call[0] === '[webhook/meta] drop').map((call) => call[1])
    expect(drops).toEqual([JSON.stringify({ reason: 'standby', channel: 'messenger' }), JSON.stringify({ reason: 'postback', channel: 'messenger' })])
  })
})
