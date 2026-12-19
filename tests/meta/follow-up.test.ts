import { createHmac } from 'node:crypto'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POST as webhook } from '../../app/api/webhook/meta/route'
import { POST as job } from '../../app/api/jobs/follow-ups/route'
import { FOLLOW_UP_INSTRUCTION, runFollowUps } from '@/lib/follow-up'
import { FOLLOW_UP } from '@/lib/follow-up-timing'
import { STYLE_RULES } from '@/lib/ai/style-rules'
import { flushAfter, geminiCalls, geminiText, graphCalls, mockGemini, mockGraph, seedClient, serviceClient, type GeminiCall } from '../harness/helpers'

/**
 * THE AUTOMATIC FOLLOW-UP (src/lib/follow-up.ts): who gets one, who never
 * does, and that nobody gets one twice. Every conversation here is built in
 * the test: a customer message and the assistant's reply, at set times, and
 * the job is run at a set time. Nothing real is sent: Meta and the model are
 * stand-ins.
 */

const TOKEN = 'EAAG-page-token-never-logged'
const PSID = 'PSID-never-logged'
const TEXT = 'FOLLOW-UP-TEXT-OF-THE-TEST'
const HOUR = 3_600_000
const MIN = 60_000

// Midday in Cairo today (10:00 UTC): never in quiet hours, and within a day of the real clock
const NOON = (() => {
  const d = new Date()
  d.setUTCHours(10, 0, 0, 0)
  return d
})()
const before = (ms: number) => new Date(NOON.getTime() - ms)

type Db = ReturnType<typeof serviceClient>
type Seeded = Awaited<ReturnType<typeof seedClient>>

beforeEach(() => {
  vi.stubEnv('META_VERIFY_TOKEN', 'verify-token-for-tests')
  vi.stubEnv('META_APP_SECRET', 'app-secret-for-tests')
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

/** The model: asked to decide, it answers this */
function model(answer: { follow_up: boolean; text: string } | (() => Response | Promise<Response>) = { follow_up: true, text: TEXT }) {
  mockGemini(async (call: GeminiCall) => {
    if (call.kind !== 'reply') return Response.json({ error: { message: 'not in this test' } }, { status: 503 })
    return typeof answer === 'function' ? answer() : geminiText(JSON.stringify(answer))
  })
}
const meta = (answer: () => Response = () => Response.json({ recipient_id: PSID, message_id: `m_OUT_${crypto.randomUUID()}` })) => mockGraph(() => answer())
const quiet = () => (['info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}))

async function client({ second = false, delay = 60 }: { second?: boolean; delay?: number } = {}) {
  const seeded = await seedClient()
  const { error } = await seeded.supabase.from('bot_settings').update({ follow_up_enabled: true, follow_up_second: second, follow_up_first_delay_minutes: delay }).eq('client_id', seeded.clientId)
  if (error) throw new Error(error.message)
  // Switched on long ago, unless a test says otherwise (the trigger stamps now(): set back as the service role cannot)
  return seeded
}

async function channelOf(seeded: Seeded, type: 'facebook' | 'instagram' | 'whatsapp' = 'facebook') {
  const { data, error } = await seeded.supabase.from('channels').insert({ client_id: seeded.clientId, type, name: type, external_id: `X-${crypto.randomUUID()}` }).select('id').single<{ id: string }>()
  if (error) throw new Error(error.message)
  const { error: secretError } = await seeded.supabase.from('channel_secrets').insert({ channel_id: data.id, access_token: TOKEN })
  if (secretError) throw new Error(secretError.message)
  return data.id
}

async function say(db: Db, conversationId: string, role: 'user' | 'assistant' | 'agent', at: Date, metadata: Record<string, unknown> | null = null, content = `${role} message`) {
  const { data, error } = await db.from('messages').insert({ conversation_id: conversationId, role, content, metadata, created_at: at.toISOString() }).select('id, seq').single<{ id: string; seq: number }>()
  if (error) throw new Error(error.message)
  return data
}

/** A customer wrote two hours before noon and the assistant answered a minute later: due for its first follow-up at noon */
async function quietCustomer(seeded: Seeded, channelId: string, { customerAt = before(2 * HOUR), columns = {} as Record<string, unknown> } = {}) {
  const { data, error } = await seeded.supabase
    .from('conversations')
    .insert({ client_id: seeded.clientId, channel_id: channelId, contact_identifier: `${PSID}-${crypto.randomUUID()}`, ...columns })
    .select('id')
    .single<{ id: string }>()
  if (error) throw new Error(error.message)
  const customer = await say(seeded.supabase, data.id, 'user', customerAt)
  const reply = await say(seeded.supabase, data.id, 'assistant', new Date(customerAt.getTime() + MIN), { model: 'test-model' })
  return { id: data.id, customer, reply }
}

const rowsOf = async (db: Db, conversationId: string) => {
  const { data } = await db.from('conversation_follow_ups').select('number, outcome, reason, message_id, customer_message_seq').eq('conversation_id', conversationId).order('number').returns<{ number: number; outcome: string | null; reason: string | null; message_id: string | null; customer_message_seq: number }[]>()
  return data ?? []
}
const messagesOf = async (db: Db, conversationId: string) => {
  const { data } = await db.from('messages').select('id, role, content, metadata').eq('conversation_id', conversationId).order('seq', { ascending: true }).returns<{ id: string; role: string; content: string; metadata: Record<string, unknown> | null }[]>()
  return data ?? []
}
const used = async (seeded: Seeded) => {
  const { data } = await seeded.supabase.from('client_subscriptions').select('messages_used').eq('client_id', seeded.clientId).maybeSingle<{ messages_used: number }>()
  return data?.messages_used ?? 0
}
/** One client's run: the test database is shared, and the job would otherwise see every test's conversations */
const run = (seeded: Seeded, now = NOON) => runFollowUps({ supabase: seeded.supabase, now, clientId: seeded.clientId })
const sends = () => graphCalls.filter((call) => call.url.endsWith('/messages') && !('sender_action' in call.body))

describe('a customer who went quiet', () => {
  it('gets one follow-up the assistant wrote: claimed, sent on the normal path, marked automatic, counted and billed once', async () => {
    const seeded = await client()
    const channelId = await channelOf(seeded)
    const conversation = await quietCustomer(seeded, channelId)
    const output = quiet()
    model()
    meta()
    const usedBefore = await used(seeded)

    const result = await run(seeded)

    expect(result).toMatchObject({ candidates: 1, sent: 1, declined: 0 })
    expect(await rowsOf(seeded.supabase, conversation.id)).toMatchObject([{ number: 1, outcome: 'sent', reason: null, customer_message_seq: conversation.customer.seq }])
    const messages = await messagesOf(seeded.supabase, conversation.id)
    expect(messages).toHaveLength(3)
    expect(messages[2]).toMatchObject({ role: 'assistant', content: TEXT, metadata: { follow_up: 1, transport: 'messenger', send: { state: 'sent' } } })
    expect((await rowsOf(seeded.supabase, conversation.id))[0].message_id).toBe(messages[2].id)
    expect(sends()).toHaveLength(1)
    expect(sends()[0].body).toMatchObject({ message: { text: TEXT }, messaging_type: 'RESPONSE' })
    // One message of the plan, one model call billed as a follow-up
    expect(await used(seeded)).toBe(usedBefore + 1)
    const { data: usage } = await seeded.supabase.from('ai_usage').select('operation').eq('client_id', seeded.clientId).eq('operation', 'follow_up')
    expect(usage).toHaveLength(1)

    // The model was given the usual prompt, the owner's instruction and the conversation
    const prompt = (geminiCalls[0].body.systemInstruction as { parts: { text: string }[] }).parts[0].text
    expect(prompt).toContain(STYLE_RULES)
    expect(prompt).toContain(FOLLOW_UP_INSTRUCTION.split('\n')[0])
    // Neither the customer nor the text is in the log
    const logged = JSON.stringify(output.flatMap((spy) => spy.mock.calls))
    expect(logged).not.toContain(TEXT)
    expect(logged).not.toContain(PSID)

    // The next run finds it done: nothing more is asked or sent
    geminiCalls.length = 0
    expect(await run(seeded)).toMatchObject({ sent: 0, notDue: { second_off: 1 } })
    expect(geminiCalls).toHaveLength(0)
    expect(sends()).toHaveLength(1)
  })

  it('two runs at once send one: the claim is the row, and the second cannot insert it', async () => {
    const seeded = await client()
    const channelId = await channelOf(seeded)
    const conversation = await quietCustomer(seeded, channelId)
    quiet()
    model()
    meta()

    const results = await Promise.all([run(seeded), run(seeded), run(seeded)])

    expect(results.reduce((sum, result) => sum + result.sent, 0)).toBe(1)
    expect(await rowsOf(seeded.supabase, conversation.id)).toHaveLength(1)
    expect(sends()).toHaveLength(1)
    expect((await messagesOf(seeded.supabase, conversation.id)).filter((m) => m.metadata?.follow_up)).toHaveLength(1)
  })

  it('the model says no: recorded as declined, nothing sent, no message of the plan, and never asked again', async () => {
    const seeded = await client()
    const channelId = await channelOf(seeded)
    const conversation = await quietCustomer(seeded, channelId)
    quiet()
    model({ follow_up: false, text: '' })
    meta()
    const usedBefore = await used(seeded)

    expect(await run(seeded)).toMatchObject({ sent: 0, declined: 1 })
    expect(await rowsOf(seeded.supabase, conversation.id)).toMatchObject([{ number: 1, outcome: 'skipped', reason: 'model_declined', message_id: null }])
    expect(sends()).toHaveLength(0)
    expect(await used(seeded)).toBe(usedBefore)

    expect(await run(seeded)).toMatchObject({ sent: 0, declined: 0, notDue: { first_not_sent: 1 } })
    expect(geminiCalls).toHaveLength(1)
  })

  it('Meta answers "outside the window": recorded on the follow-up and the message, not retried, nobody flagged', async () => {
    const seeded = await client()
    const channelId = await channelOf(seeded)
    const conversation = await quietCustomer(seeded, channelId)
    quiet()
    model()
    meta(() => Response.json({ error: { message: 'x', code: 10, error_subcode: 2018278 } }, { status: 400 }))
    const usedBefore = await used(seeded)

    expect(await run(seeded)).toMatchObject({ sent: 0, failed: { outside_window: 1 } })
    expect(await rowsOf(seeded.supabase, conversation.id)).toMatchObject([{ number: 1, outcome: 'failed', reason: 'outside_window' }])
    expect(sends()).toHaveLength(1)
    expect(await used(seeded)).toBe(usedBefore)
    const { data } = await seeded.supabase.from('conversations').select('needs_human_since').eq('id', conversation.id).single<{ needs_human_since: string | null }>()
    expect(data!.needs_human_since).toBeNull()

    await run(seeded)
    expect(sends()).toHaveLength(1)
  })

  it('the customer writes while the model is thinking: nothing is written or sent', async () => {
    const seeded = await client()
    const channelId = await channelOf(seeded)
    const conversation = await quietCustomer(seeded, channelId)
    quiet()
    model(async () => {
      await say(seeded.supabase, conversation.id, 'user', new Date())
      return geminiText(JSON.stringify({ follow_up: true, text: TEXT }))
    })
    meta()

    expect(await run(seeded)).toMatchObject({ sent: 0, skipped: { withheld: 1 } })
    expect(await rowsOf(seeded.supabase, conversation.id)).toMatchObject([{ outcome: 'skipped', reason: 'withheld_visitor', message_id: null }])
    expect(sends()).toHaveLength(0)
    expect((await messagesOf(seeded.supabase, conversation.id)).some((m) => m.content === TEXT)).toBe(false)
  })
})

describe('who never gets one', () => {
  type Setup = (seeded: Seeded, channelId: string) => Promise<{ id: string }>
  const plain: Setup = (seeded, channelId) => quietCustomer(seeded, channelId)
  const withColumns =
    (columns: Record<string, unknown>): Setup =>
    (seeded, channelId) =>
      quietCustomer(seeded, channelId, { columns })

  const STOPS: [string, string, { channel?: 'whatsapp'; setup?: Setup; after?: (seeded: Seeded, channelId: string, conversationId: string) => Promise<unknown> }][] = [
    ['the client’s switch is off', 'none', { after: (seeded) => Promise.resolve(seeded.supabase.from('bot_settings').update({ follow_up_enabled: false }).eq('client_id', seeded.clientId)) }],
    ['a WhatsApp conversation', 'not_messenger_or_instagram', { channel: 'whatsapp' }],
    ['a comment thread', 'not_private_thread', { setup: withColumns({ thread: 'comments' }) }],
    ['a closed conversation', 'closed', { after: (seeded, _c, id) => Promise.resolve(seeded.supabase.from('conversations').update({ status: 'closed' }).eq('id', id)) }],
    ['auto-reply is off', 'person_has_it', { after: (seeded, _c, id) => Promise.resolve(seeded.supabase.from('conversations').update({ auto_reply_enabled: false }).eq('id', id)) }],
    ['the team is needed', 'needs_team', { after: (seeded, _c, id) => Promise.resolve(seeded.supabase.from('conversations').update({ needs_human_since: new Date().toISOString(), needs_human_reason: 'no_answer' }).eq('id', id)) }],
    ['the customer is upset', 'upset', { after: (seeded, _c, id) => Promise.resolve(seeded.supabase.from('conversations').update({ upset_since: new Date().toISOString(), upset_message_seq: 1 }).eq('id', id)) }],
    ['the channel is paused', 'not_live', { after: (seeded, channelId) => Promise.resolve(seeded.supabase.from('channels').update({ is_active: false }).eq('id', channelId)) }],
    ['the organisation is disabled', 'not_live', { after: (seeded) => Promise.resolve(seeded.supabase.from('organizations').update({ is_active: false }).eq('id', seeded.organizationId)) }],
    [
      'the customer left their details',
      'details_or_booked',
      { after: (seeded, _c, id) => Promise.resolve(seeded.supabase.from('leads').insert({ client_id: seeded.clientId, conversation_id: id, status: 'new', name: 'Test Person', phone: '+201012345678' })) },
    ],
    [
      'the customer booked',
      'details_or_booked',
      { after: (seeded, _c, id) => Promise.resolve(seeded.supabase.from('leads').insert({ client_id: seeded.clientId, conversation_id: id, status: 'appointment_booked', name: 'Test Person', phone: '+201012345678' })) },
    ],
    ['the last message is a fixed notice, not a reply the assistant wrote', 'last_not_a_reply', { after: (seeded, _c, id) => say(seeded.supabase, id, 'assistant', before(HOUR), { notice: 'handoff' }) }],
    ['the last message is the service-down fallback', 'last_not_a_reply', { after: (seeded, _c, id) => say(seeded.supabase, id, 'assistant', before(HOUR), { model: 'test-model', fallback: 'ai_unavailable' }) }],
    [
      'there is no customer message to follow',
      'nothing_to_follow',
      {
        setup: async (seeded, channelId) => {
          const { data } = await seeded.supabase.from('conversations').insert({ client_id: seeded.clientId, channel_id: channelId, contact_identifier: `${PSID}-${crypto.randomUUID()}` }).select('id').single<{ id: string }>()
          // The assistant wrote, and no customer message is there to follow
          await say(seeded.supabase, data!.id, 'assistant', before(2 * HOUR), { model: 'test-model' })
          return { id: data!.id }
        },
      },
    ],
    [
      'the plan’s messages are used up',
      'limit_reached',
      {
        after: async (seeded) => {
          const { data } = await seeded.supabase.from('client_subscriptions').select('plan:plans(messages_limit)').eq('client_id', seeded.clientId).single<{ plan: { messages_limit: number } }>()
          await seeded.supabase.from('client_subscriptions').update({ messages_used: data!.plan.messages_limit }).eq('client_id', seeded.clientId)
        },
      },
    ],
  ]

  it.each(STOPS)('%s (%s)', async (_name, reason, { channel, setup = plain, after }) => {
    const seeded = await client()
    const channelId = await channelOf(seeded, channel ?? 'facebook')
    const conversation = await setup(seeded, channelId)
    await after?.(seeded, channelId, conversation.id)
    quiet()
    model()
    meta()

    const result = await run(seeded)

    expect(result.sent).toBe(0)
    if (reason !== 'none') expect(result.stopped).toEqual({ [reason]: 1 })
    expect(geminiCalls).toHaveLength(0)
    expect(sends()).toHaveLength(0)
    expect(await rowsOf(seeded.supabase, conversation.id)).toEqual([])
  })

  it('the customer replied, or a person answered: not a candidate at all', async () => {
    const seeded = await client()
    const channelId = await channelOf(seeded)
    const replied = await quietCustomer(seeded, channelId)
    await say(seeded.supabase, replied.id, 'user', before(30 * MIN))
    const answered = await quietCustomer(seeded, channelId)
    await say(seeded.supabase, answered.id, 'agent', before(30 * MIN))
    quiet()
    model()
    meta()

    expect(await run(seeded)).toMatchObject({ candidates: 0, sent: 0 })
    expect(geminiCalls).toHaveLength(0)
  })

  it('too early, or too late: inside the delay, and with less than 30 minutes of the 24 hours left', async () => {
    const seeded = await client({ delay: 180 })
    const channelId = await channelOf(seeded)
    await quietCustomer(seeded, channelId) // answered two hours ago, the delay is three
    await quietCustomer(seeded, channelId, { customerAt: before(23 * HOUR + 40 * MIN) })
    quiet()
    model()
    meta()

    expect(await run(seeded)).toMatchObject({ sent: 0, notDue: { wait: 1, window: 1 } })
    expect(geminiCalls).toHaveLength(0)
  })

  it('in the night where the business is: it waits', async () => {
    const seeded = await client()
    const channelId = await channelOf(seeded)
    await quietCustomer(seeded, channelId)
    quiet()
    model()
    meta()
    // The client's first branch is in a timezone where the test's noon is the middle of the night
    await seeded.supabase.from('branches').update({ timezone: 'Pacific/Auckland' }).eq('client_id', seeded.clientId)
    const { data: branches } = await seeded.supabase.from('branches').select('id').eq('client_id', seeded.clientId)
    if ((branches ?? []).length === 0) await seeded.supabase.from('branches').insert({ client_id: seeded.clientId, name: 'Main Branch', timezone: 'Pacific/Auckland' })

    expect(await run(seeded)).toMatchObject({ sent: 0, notDue: { wait: 1 } })
    expect(sends()).toHaveLength(0)
  })
})

describe('the second follow-up, the count and the caps', () => {
  /**
   * The customer wrote 21 and a half hours before `now`, was answered, and got the first follow-up an hour after
   * they wrote: due for the second at `now`.
   */
  async function afterFirst(seeded: Seeded, channelId: string, now: Date) {
    const customerAt = new Date(now.getTime() - 21 * HOUR - 30 * MIN)
    const conversation = await quietCustomer(seeded, channelId, { customerAt })
    const firstAt = new Date(customerAt.getTime() + HOUR)
    const first = await say(seeded.supabase, conversation.id, 'assistant', firstAt, { model: 'test-model', follow_up: 1 })
    const { error } = await seeded.supabase
      .from('conversation_follow_ups')
      .insert({ conversation_id: conversation.id, client_id: seeded.clientId, number: 1, customer_message_seq: conversation.customer.seq, outcome: 'sent', message_id: first.id, created_at: firstAt.toISOString(), completed_at: firstAt.toISOString() })
    if (error) throw new Error(error.message)
    return conversation
  }
  // Noon in Cairo three days from now: a customer who wrote 21 and a half hours before it wrote AFTER the switch
  // went on (the database stamps that at the real clock, and nothing else can set it)
  const LATER = new Date(NOON.getTime() + 72 * HOUR)

  it('goes 21 hours after the customer’s last message when the client turned it on, as number 2, and that is the last', async () => {
    const seeded = await client({ second: true })
    const channelId = await channelOf(seeded)
    const conversation = await afterFirst(seeded, channelId, LATER)
    quiet()
    model()
    meta()

    expect(await run(seeded, LATER)).toMatchObject({ sent: 1 })
    expect(await rowsOf(seeded.supabase, conversation.id)).toMatchObject([{ number: 1, outcome: 'sent' }, { number: 2, outcome: 'sent' }])
    expect((await messagesOf(seeded.supabase, conversation.id)).at(-1)).toMatchObject({ content: TEXT, metadata: { follow_up: 2 } })
    // The model was told which one this is
    expect((geminiCalls[0].body.systemInstruction as { parts: { text: string }[] }).parts[0].text).toContain('This is follow-up number 2.')
    // Run again: nothing more is asked or sent
    expect(await run(seeded, LATER)).toMatchObject({ sent: 0 })
    expect(geminiCalls).toHaveLength(1)
    expect(sends()).toHaveLength(1)
  })

  it('not when the client left the second off', async () => {
    const seeded = await client({ second: false })
    const channelId = await channelOf(seeded)
    await afterFirst(seeded, channelId, LATER)
    quiet()
    model()
    meta()
    expect(await run(seeded, LATER)).toMatchObject({ sent: 0, notDue: { second_off: 1 } })
  })

  it('first activation: a customer who wrote before the client switched follow-ups on gets the first only', async () => {
    const seeded = await client({ second: true })
    const channelId = await channelOf(seeded)
    // Due for the second at today's noon: they wrote yesterday, before the switch went on (just now)
    const conversation = await afterFirst(seeded, channelId, NOON)
    const { data: stamped } = await seeded.supabase.from('bot_settings').select('follow_up_enabled_at').eq('client_id', seeded.clientId).single<{ follow_up_enabled_at: string | null }>()
    expect(stamped!.follow_up_enabled_at).not.toBeNull()
    quiet()
    model()
    meta()

    expect(await run(seeded)).toMatchObject({ sent: 0, notDue: { before_activation: 1 } })
    expect(await rowsOf(seeded.supabase, conversation.id)).toHaveLength(1)
    expect(geminiCalls).toHaveLength(0)
  })

  it('the activation time is the database’s: set when the switch goes on, kept while it stays on, and not something a client can send', async () => {
    const seeded = await seedClient()
    const read = async () => (await seeded.supabase.from('bot_settings').select('follow_up_enabled_at').eq('client_id', seeded.clientId).single<{ follow_up_enabled_at: string | null }>()).data!.follow_up_enabled_at
    expect(await read()).toBeNull()
    await seeded.supabase.from('bot_settings').update({ follow_up_enabled: true, follow_up_enabled_at: '2020-01-01T00:00:00Z' }).eq('client_id', seeded.clientId)
    const on = await read()
    expect(on).not.toBeNull()
    expect(new Date(on!).getUTCFullYear()).toBeGreaterThan(2020)
    await seeded.supabase.from('bot_settings').update({ follow_up_second: true, follow_up_enabled_at: null }).eq('client_id', seeded.clientId)
    expect(await read()).toBe(on)
  })

  it('never a fourth follow-up to one conversation in 24 hours', async () => {
    const seeded = await client()
    const channelId = await channelOf(seeded)
    const conversation = await quietCustomer(seeded, channelId)
    for (const [index, hours] of [20, 12, 6].entries()) {
      const { error } = await seeded.supabase
        .from('conversation_follow_ups')
        .insert({ conversation_id: conversation.id, client_id: seeded.clientId, number: 1, customer_message_seq: -1 - index, outcome: 'sent', created_at: before(hours * HOUR).toISOString() })
      if (error) throw new Error(error.message)
    }
    quiet()
    model()
    meta()

    expect(await run(seeded)).toMatchObject({ sent: 0, notDue: { day_limit: 1 } })
    expect(geminiCalls).toHaveLength(0)
  })

  it('at most ten sends per client in a run: the rest go in the next', async () => {
    const seeded = await client()
    const channelId = await channelOf(seeded)
    for (let i = 0; i < FOLLOW_UP.MAX_SENDS_PER_CLIENT_PER_RUN + 2; i += 1) await quietCustomer(seeded, channelId)
    quiet()
    model()
    meta()

    expect(await run(seeded)).toMatchObject({ sent: FOLLOW_UP.MAX_SENDS_PER_CLIENT_PER_RUN, capped: true })
    expect(await run(seeded)).toMatchObject({ sent: 2 })
    expect(sends()).toHaveLength(FOLLOW_UP.MAX_SENDS_PER_CLIENT_PER_RUN + 2)
  })
})

describe('the job’s door', () => {
  const call = (secret?: string) => job(new NextRequest('https://app.mudrik-ai.com/api/jobs/follow-ups', { method: 'POST', headers: secret ? { Authorization: `Bearer ${secret}` } : {} }))

  it('refuses everyone while FOLLOW_UP_JOB_SECRET is not set', async () => {
    quiet()
    vi.stubEnv('FOLLOW_UP_JOB_SECRET', '')
    expect((await call('anything')).status).toBe(503)
    expect((await call()).status).toBe(503)
  })

  it('refuses a missing or wrong secret, and answers counts only to the right one', async () => {
    quiet()
    vi.stubEnv('FOLLOW_UP_JOB_SECRET', 'the-right-secret')
    expect((await call()).status).toBe(401)
    expect((await call('the-wrong-secret')).status).toBe(401)
    expect((await call('the-right-secret-and-more')).status).toBe(401)

    const response = await call('the-right-secret')
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['candidates', 'capped', 'declined', 'failed', 'notDue', 'sent', 'skipped', 'stopped'])
    expect(JSON.stringify(body)).not.toContain('the-right-secret')
  })
})

describe('a conversation an ad started', () => {
  it('is marked when its message carries an ad’s referral, the shape is logged without a value, and nothing sends by it', async () => {
    const seeded = await seedClient()
    const pageId = `PAGE-${crypto.randomUUID()}`
    const { data: channel } = await seeded.supabase.from('channels').insert({ client_id: seeded.clientId, type: 'facebook', name: 'Messenger', external_id: pageId }).select('id').single<{ id: string }>()
    await seeded.supabase.from('channel_secrets').insert({ channel_id: channel!.id, access_token: TOKEN })
    const [info] = quiet()
    mockGemini(() => Response.json({ error: { message: 'no model in this test' } }, { status: 503 }))
    meta()

    const body = JSON.stringify({
      object: 'page',
      entry: [{ id: pageId, time: 1, messaging: [{ sender: { id: PSID }, recipient: { id: pageId }, timestamp: 1, message: { mid: `m_${crypto.randomUUID()}`, text: 'hello', referral: { source: 'ADS', type: 'OPEN_THREAD', ad_id: 'AD-ID-never-logged', ref: 'REF-never-logged' } } }] }],
    })
    await webhook(new NextRequest('https://app.mudrik-ai.com/api/webhook/meta', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': `sha256=${createHmac('sha256', 'app-secret-for-tests').update(body).digest('hex')}` }, body }))
    await flushAfter()

    const { data } = await seeded.supabase.from('conversations').select('ad_started_at').eq('channel_id', channel!.id).single<{ ad_started_at: string | null }>()
    expect(data!.ad_started_at).not.toBeNull()
    const logged = info.mock.calls.filter((c) => c[0] === '[webhook/meta] ad referral').map((c) => c[1] as string)
    expect(logged.length).toBeLessThanOrEqual(1)
    for (const line of logged) {
      expect(JSON.parse(line)).toEqual({ channel: 'messenger', kind: 'message', shape: { ad_id: 'string', ref: 'string', source: 'string', type: 'string' } })
      expect(line).not.toContain('never-logged')
    }
    expect(FOLLOW_UP.AD_WINDOW_ENABLED).toBe(false)
  })
})

describe('"no reply yet" counts from the last real reply', () => {
  it('a follow-up does not restart its clock', async () => {
    const seeded = await seedClient()
    const channelId = await channelOf(seeded)
    const now = Date.now()
    const { data } = await seeded.supabase.from('conversations').insert({ client_id: seeded.clientId, channel_id: channelId, contact_identifier: `${PSID}-${crypto.randomUUID()}` }).select('id').single<{ id: string }>()
    await say(seeded.supabase, data!.id, 'user', new Date(now - 6 * HOUR))
    await say(seeded.supabase, data!.id, 'assistant', new Date(now - 5 * HOUR), { model: 'test-model' })
    const alert = async () => (await seeded.supabase.from('conversations').select('alert:conversation_alert').eq('id', data!.id).single<{ alert: string | null }>()).data!.alert
    expect(await alert()).toBe('no_reply')

    // A follow-up an hour ago: we wrote "last" an hour ago, and the customer has still not answered for five
    await say(seeded.supabase, data!.id, 'assistant', new Date(now - HOUR), { model: 'test-model', follow_up: 1 })
    expect(await alert()).toBe('no_reply')

    // Without the follow-up mark the same message would be a fresh reply, and the clock would restart
    const fresh = await seeded.supabase.from('conversations').insert({ client_id: seeded.clientId, channel_id: channelId, contact_identifier: `${PSID}-${crypto.randomUUID()}` }).select('id').single<{ id: string }>()
    await say(seeded.supabase, fresh.data!.id, 'user', new Date(now - 6 * HOUR))
    await say(seeded.supabase, fresh.data!.id, 'assistant', new Date(now - HOUR), { model: 'test-model' })
    expect((await seeded.supabase.from('conversations').select('alert:conversation_alert').eq('id', fresh.data!.id).single<{ alert: string | null }>()).data!.alert).toBeNull()
  })
})
