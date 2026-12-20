import { createHmac } from 'node:crypto'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sendAgentMessage } from '@/lib/actions/conversations'
import { canManageClient } from '@/lib/auth/permissions'
import { sendFollowUpMessage } from '@/lib/meta/inbound'
import { POST } from '../../app/api/webhook/meta/route'
import { createUser, flushAfter, mockGemini, mockGraph, seedClient, serviceClient, type GeminiCall, type TestUser } from '../harness/helpers'
import { analyseTranscript, botReply } from '../leads/webhook'

/**
 * AN ECHO OF OUR OWN MESSAGE IS NEVER A STAFF REPLY (20 December 2026, seen
 * in production: the bot's reply stored again as an unnamed staff message,
 * and the bot paused). Every kind of message we send, on Messenger and
 * Instagram, with its echo arriving before the send's answer and after it,
 * under the id the send recorded and under another one. A reply typed in the
 * Messenger or Instagram app is still a person's, and still pauses the bot.
 */

const APP_SECRET = 'app-secret-for-tests'
const APP_ID = '1764087628157038'
const PAGE_INBOX = 26390203743090
const TEXT = 'OUR-MESSAGE-TEXT'
const STAFF = 'STAFF-MESSAGE-TEXT'

const session = { user: null as TestUser | null }
vi.mock('@/lib/auth/session', () => ({
  getSession: async () => {
    const { userClient, serviceClient: service } = await import('../harness/helpers')
    return { supabase: session.user ? userClient(session.user.id) : service(), profile: session.user, impersonation: null }
  },
  isImpersonating: async () => false,
  canManage: (profile: { role: string }) => canManageClient(profile.role),
}))
vi.mock('next/cache', () => ({ revalidatePath: () => {} }))

beforeEach(() => {
  vi.stubEnv('META_VERIFY_TOKEN', 'verify-token-for-tests')
  vi.stubEnv('META_APP_SECRET', APP_SECRET)
  vi.stubEnv('META_APP_ID', APP_ID)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  session.user = null
})

type Type = 'facebook' | 'instagram'
const newId = (prefix: string) => `${prefix}_${crypto.randomUUID()}`

async function live(type: Type) {
  const seeded = await seedClient()
  const service = serviceClient()
  const accountId = newId('ACCOUNT')
  const person = newId('PERSON')
  const { data: channel, error } = await service.from('channels').insert({ client_id: seeded.clientId, type, name: type, external_id: accountId }).select('id').single<{ id: string }>()
  if (error) throw error
  const { error: secretError } = await service.from('channel_secrets').insert({ channel_id: channel.id, access_token: 'EAAG-never-logged' })
  if (secretError) throw secretError
  const { data: conversation, error: conversationError } = await service
    .from('conversations')
    .insert({ client_id: seeded.clientId, channel_id: channel.id, contact_identifier: person, contact_name: 'visitor', thread: 'dm', status: 'new' })
    .select('id')
    .single<{ id: string }>()
  if (conversationError) throw conversationError
  return { ...seeded, service, type, accountId, person, channelId: channel.id, conversationId: conversation.id }
}
type Live = Awaited<ReturnType<typeof live>>

async function deliver(on: Live, event: Record<string, unknown>) {
  const body = JSON.stringify({ object: on.type === 'instagram' ? 'instagram' : 'page', entry: [{ id: on.accountId, time: Date.now(), messaging: [{ timestamp: Date.now(), ...event }] }] })
  await POST(
    new NextRequest('https://app.mudrik-ai.com/api/webhook/meta', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}` },
      body,
    })
  )
  await flushAfter()
}

const echo = (on: Live, mid: string, text: string, extra: Record<string, unknown> = {}, timestamp = Date.now()) =>
  deliver(on, { sender: { id: on.accountId }, recipient: { id: on.person }, timestamp, message: { mid, is_echo: true, text, ...extra } })

const customerWrites = (on: Live, message: Record<string, unknown> = { text: 'hello' }) =>
  deliver(on, { sender: { id: on.person }, recipient: { id: on.accountId }, message: { mid: newId('m_IN'), ...message } })

function quiet() {
  const spies = (['info', 'warn', 'error', 'log'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}))
  return () => JSON.stringify(spies.flatMap((spy) => spy.mock.calls))
}

/** Meta answers every send with `mid`; `during` runs while the send is still waiting for that answer */
const meta = (mid: string, during?: () => Promise<void>) =>
  mockGraph(async () => {
    await during?.()
    return Response.json({ recipient_id: 'x', message_id: mid })
  })

const bot = () =>
  mockGemini((call: GeminiCall) => {
    if (call.kind === 'embedding') return Response.json({ error: { message: 'no embeddings in tests' } }, { status: 503 })
    if (call.kind === 'reply') return botReply(TEXT, null, null)
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(analyseTranscript(call)) }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } })
  })

type Row = { role: string; content: string; metadata: { echo?: boolean; notice?: string; send?: { state?: string; messageId?: string | null } } | null }
async function outbound(on: Live) {
  const { data, error } = await on.service.from('messages').select('role, content, metadata').eq('conversation_id', on.conversationId).in('role', ['assistant', 'agent']).returns<Row[]>()
  if (error) throw error
  return data
}
async function botIsOn(on: Live) {
  const { data, error } = await on.service.from('conversations').select('auto_reply_enabled').eq('id', on.conversationId).single<{ auto_reply_enabled: boolean }>()
  if (error) throw error
  return data.auto_reply_enabled
}

/** Each way a message of ours goes out. `pauses`: a dashboard reply hands the conversation over by itself, as it should */
const SENDERS: { name: string; pauses: boolean; send: (on: Live) => Promise<void> }[] = [
  {
    name: 'the bot’s reply',
    pauses: false,
    send: async (on) => {
      bot()
      await customerWrites(on)
    },
  },
  {
    name: 'a dashboard reply',
    pauses: true,
    send: async (on) => {
      session.user = await createUser('org_admin', on.organizationId, 'Staff')
      expect((await sendAgentMessage(on.conversationId, TEXT)).ok).toBe(true)
    },
  },
  {
    name: 'a follow-up',
    pauses: false,
    send: async (on) => {
      const { data, error } = await on.service.from('messages').insert({ conversation_id: on.conversationId, role: 'user', content: 'hello' }).select('id').single<{ id: string }>()
      if (error) throw error
      const result = await sendFollowUpMessage({ supabase: on.service, channel: { id: on.channelId, type: on.type }, conversationId: on.conversationId, to: on.person, answers: data.id, body: TEXT, metadata: { follow_up: 1 } })
      expect(result.kind).toBe('sent')
    },
  },
]

describe.each(['facebook', 'instagram'] as const)('on %s', (type) => {
  describe.each(SENDERS)('$name', ({ pauses, send }) => {
    const onlyOurs = async (on: Live) => {
      expect((await outbound(on)).map((row) => [row.content, row.metadata?.echo ?? false])).toEqual([[TEXT, false]])
      expect(await botIsOn(on)).toBe(!pauses)
    }

    it('echoed before the send’s answer is saved', async () => {
      const on = await live(type)
      const output = quiet()
      const mid = newId('m_OUT')
      meta(mid, () => echo(on, mid, TEXT))
      await send(on)
      expect(output()).toContain('echo of ours, before its send was recorded')
      await onlyOurs(on)
    })

    it('echoed after the send is saved', async () => {
      const on = await live(type)
      quiet()
      const mid = newId('m_OUT')
      meta(mid)
      await send(on)
      await echo(on, mid, TEXT)
      await onlyOurs(on)
    })

    it('echoed after the send is saved, under an id that is not the one saved', async () => {
      const on = await live(type)
      const output = quiet()
      meta(newId('m_OUT'))
      await send(on)
      await echo(on, newId('m_OTHER'), TEXT)
      expect(output()).toContain('echo of ours, under another id')
      expect(output()).not.toContain(TEXT)
      await onlyOurs(on)
    })
  })

  it('a fixed notice of ours, echoed under another id', async () => {
    const on = await live(type)
    quiet()
    meta(newId('m_OUT'))
    await customerWrites(on, { attachments: [{ type: 'file', payload: { url: 'https://cdn.example/x' } }] })
    const [notice, ...rest] = await outbound(on)
    expect(rest).toEqual([])
    expect(notice.metadata?.notice).toBeDefined()

    await echo(on, newId('m_OTHER'), notice.content)
    expect(await outbound(on)).toHaveLength(1)
    expect(await botIsOn(on)).toBe(true)
  })

  it('Meta answered the send without an id: the row takes the echo’s', async () => {
    const on = await live(type)
    quiet()
    bot()
    mockGraph(() => Response.json({ recipient_id: 'x' }))
    await customerWrites(on)
    const mid = newId('m_OUT')
    await echo(on, mid, TEXT)
    const rows = await outbound(on)
    expect(rows).toHaveLength(1)
    expect(rows[0].metadata?.send).toMatchObject({ state: 'sent', messageId: mid })
    expect(await botIsOn(on)).toBe(true)
  })

  it('a reply typed in the app is a person’s: stored, and the bot is paused, even just after a reply of ours', async () => {
    const on = await live(type)
    quiet()
    bot()
    meta(newId('m_OUT'))
    await customerWrites(on)
    expect(await botIsOn(on)).toBe(true)

    await echo(on, newId('m_STAFF'), STAFF, type === 'facebook' ? { app_id: PAGE_INBOX } : {})
    expect((await outbound(on)).map((row) => [row.role, row.content]).sort()).toEqual([
      ['agent', STAFF],
      ['assistant', TEXT],
    ])
    expect(await botIsOn(on)).toBe(false)
  })

  it('the same words as an earlier message of ours, but typed long after it: a person’s', async () => {
    const on = await live(type)
    quiet()
    bot()
    meta(newId('m_OUT'))
    await customerWrites(on)
    await echo(on, newId('m_STAFF'), TEXT, {}, Date.now() + 60 * 60_000)
    expect((await outbound(on)).map((row) => row.role).sort()).toEqual(['agent', 'assistant'])
    expect(await botIsOn(on)).toBe(false)
  })
})

it('the same words typed in the Page inbox moments after ours are a person’s: the echo says where it was typed', async () => {
  const on = await live('facebook')
  quiet()
  bot()
  meta(newId('m_OUT'))
  await customerWrites(on)
  await echo(on, newId('m_STAFF'), TEXT, { app_id: PAGE_INBOX })
  expect((await outbound(on)).map((row) => row.role).sort()).toEqual(['agent', 'assistant'])
  expect(await botIsOn(on)).toBe(false)
})

it('Messenger: an echo carrying our app id is ours, with no row to match', async () => {
  const on = await live('facebook')
  quiet()
  await echo(on, newId('m_OTHER'), 'unmatched', { app_id: Number(APP_ID) })
  expect(await outbound(on)).toEqual([])
  expect(await botIsOn(on)).toBe(true)
})

describe('Instagram, whose docs give an echo no app_id: one that comes is logged and decides nothing', () => {
  it('a person’s reply carrying our app id is still a person’s: stored, and the bot is paused', async () => {
    const on = await live('instagram')
    const output = quiet()
    await echo(on, newId('m_STAFF'), STAFF, { app_id: Number(APP_ID) })
    expect((await outbound(on)).map((row) => [row.role, row.content])).toEqual([['agent', STAFF]])
    expect(await botIsOn(on)).toBe(false)
    expect(output()).toContain('"app":"ours"')
  })

  it('our reply carrying the Page inbox’s app id is still ours', async () => {
    const on = await live('instagram')
    quiet()
    bot()
    meta(newId('m_OUT'))
    await customerWrites(on)
    await echo(on, newId('m_OTHER'), TEXT, { app_id: PAGE_INBOX })
    expect((await outbound(on)).map((row) => row.role)).toEqual(['assistant'])
    expect(await botIsOn(on)).toBe(true)
  })
})

it('WhatsApp: a coexistence echo (smb_message_echoes) is not read as a message: nothing is stored or sent', async () => {
  const seeded = await seedClient()
  const service = serviceClient()
  quiet()
  const phoneId = newId('PHONE')
  const { data: channel, error } = await service.from('channels').insert({ client_id: seeded.clientId, type: 'whatsapp', name: 'whatsapp', external_id: phoneId }).select('id').single<{ id: string }>()
  if (error) throw error
  const value = { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneId }, message_echoes: [{ from: '15550000000', to: '201000000000', id: newId('wamid'), timestamp: '1792569600', type: 'text', text: { body: STAFF } }] }
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'smb_message_echoes', value }] }] })
  await POST(new NextRequest('https://app.mudrik-ai.com/api/webhook/meta', { method: 'POST', headers: { 'X-Hub-Signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}` }, body }))
  await flushAfter()
  const { data } = await service.from('conversations').select('id').eq('channel_id', channel.id)
  expect(data).toEqual([])
})
