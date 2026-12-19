import { describe, expect, it, vi } from 'vitest'
import { raiseUpset } from '@/lib/ai/lead-detection'
import { CONVERSATION_ALERT_THRESHOLDS } from '@/lib/types/conversations'
import { createUser, seedClient, serviceClient, userClient } from '../harness/helpers'

/**
 * THE STAGE AND THE ALERT OF A CONVERSATION (20261129100000): read by the
 * database from the open lead, the conversation's own columns and the clock,
 * never stored. The filter and the counts are the same two functions, so
 * what a chip shows, what a chip filters and what a chip counts cannot differ.
 */

type Seeded = Awaited<ReturnType<typeof seedClient>>
const HOUR = 3_600_000
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

async function conversation(seeded: Seeded, columns: Record<string, unknown> = {}) {
  const { data, error } = await seeded.supabase
    .from('conversations')
    .insert({ client_id: seeded.clientId, channel_id: seeded.channelId, contact_identifier: `c-${crypto.randomUUID()}`, ...columns })
    .select('id')
    .single<{ id: string }>()
  if (error) throw new Error(error.message)
  return data.id
}

async function lead(seeded: Seeded, conversationId: string, columns: Record<string, unknown>) {
  const { error } = await seeded.supabase.from('leads').insert({ client_id: seeded.clientId, conversation_id: conversationId, status: 'new', ...columns })
  if (error) throw new Error(error.message)
}

async function read(seeded: Seeded, id: string) {
  const { data, error } = await seeded.supabase
    .from('conversations')
    .select('stage:conversation_stage, alert:conversation_alert')
    .eq('id', id)
    .single<{ stage: string | null; alert: string | null }>()
  if (error) throw new Error(error.message)
  return data
}

describe('the three thresholds', () => {
  it('are the same in the database, which decides, and in the app, which words the hint', async () => {
    const { data, error } = await serviceClient().rpc('conversation_alert_thresholds')
    expect(error).toBeNull()
    expect((data as unknown[])[0]).toEqual({
      waiting_grace_seconds: CONVERSATION_ALERT_THRESHOLDS.WAITING_GRACE_SECONDS,
      no_reply_after_hours: CONVERSATION_ALERT_THRESHOLDS.NO_REPLY_AFTER_HOURS,
      no_reply_max_days: CONVERSATION_ALERT_THRESHOLDS.NO_REPLY_MAX_DAYS,
    })
  })
})

describe('the stage: booked > details_captured > numbers_sent > enquiry', () => {
  it('is enquiry with nothing, and numbers_sent once numbers went out', async () => {
    const seeded = await seedClient()
    expect((await read(seeded, await conversation(seeded))).stage).toBe('enquiry')
    expect((await read(seeded, await conversation(seeded, { numbers_sent_at: ago(HOUR) }))).stage).toBe('numbers_sent')
  })

  it('an open lead with a name alone changes nothing; with a name and a phone it is details_captured, over numbers_sent', async () => {
    const seeded = await seedClient()
    const named = await conversation(seeded, { numbers_sent_at: ago(HOUR) })
    await lead(seeded, named, { name: 'Test Person' })
    expect((await read(seeded, named)).stage).toBe('numbers_sent')

    const complete = await conversation(seeded, { numbers_sent_at: ago(HOUR) })
    await lead(seeded, complete, { name: 'Test Person', phone: '+201012345678' })
    expect((await read(seeded, complete)).stage).toBe('details_captured')
  })

  it('an appointment, or the booked status, is booked, over everything', async () => {
    const seeded = await seedClient()
    const withTime = await conversation(seeded, { numbers_sent_at: ago(HOUR) })
    await lead(seeded, withTime, { name: 'Test Person', phone: '+201012345678', appointment_at: new Date(Date.now() + 24 * HOUR).toISOString() })
    expect((await read(seeded, withTime)).stage).toBe('booked')

    const byStatus = await conversation(seeded)
    await lead(seeded, byStatus, { name: 'Test Person', phone: '+201012345678', status: 'appointment_booked' })
    expect((await read(seeded, byStatus)).stage).toBe('booked')

    // The lead panel reads it through the lead, as a member of the organisation
    const admin = await createUser('org_admin', seeded.organizationId, 'Org Admin')
    const { data, error } = await userClient(admin.id)
      .from('leads')
      .select('id, conversation:conversations(id, stage:conversation_stage)')
      .eq('conversation_id', byStatus)
      .single<{ conversation: { id: string; stage: string } }>()
    expect(error).toBeNull()
    expect(data!.conversation).toEqual({ id: byStatus, stage: 'booked' })
  })

  it('a finished visit is not the open lead: the stage falls back to numbers_sent or enquiry', async () => {
    const seeded = await seedClient()
    const finished = await conversation(seeded)
    await lead(seeded, finished, { name: 'Test Person', phone: '+201012345678', status: 'showed_up', appointment_at: ago(48 * HOUR) })
    expect((await read(seeded, finished)).stage).toBe('enquiry')

    const lost = await conversation(seeded, { numbers_sent_at: ago(HOUR) })
    await lead(seeded, lost, { name: 'Test Person', phone: '+201012345678', status: 'lost' })
    expect((await read(seeded, lost)).stage).toBe('numbers_sent')
  })

  it('a closed conversation has no stage and no alert', async () => {
    const seeded = await seedClient()
    const closed = await conversation(seeded, { status: 'closed', needs_human_since: ago(HOUR), needs_human_reason: 'no_answer', upset_since: ago(HOUR) })
    await lead(seeded, closed, { name: 'Test Person', phone: '+201012345678', status: 'appointment_booked' })
    expect(await read(seeded, closed)).toEqual({ stage: null, alert: null })
  })
})

describe('the alert: needs_team > upset > waiting > no_reply', () => {
  it('waiting: the customer wrote last, past the grace period and not within it', async () => {
    const seeded = await seedClient()
    const justNow = await conversation(seeded, { last_message_role: 'user', last_message_at: ago(30_000) })
    const earlier = await conversation(seeded, { last_message_role: 'user', last_message_at: ago(10 * 60_000) })
    expect((await read(seeded, justNow)).alert).toBeNull()
    expect((await read(seeded, earlier)).alert).toBe('waiting')
  })

  it('no_reply: we wrote last, more than three hours and less than seven days ago, and the customer is not past numbers_sent', async () => {
    const seeded = await seedClient()
    const ours = (hours: number, columns: Record<string, unknown> = {}) => conversation(seeded, { last_message_role: 'assistant', last_message_at: ago(hours * HOUR), ...columns })
    expect((await read(seeded, await ours(1))).alert).toBeNull()
    expect((await read(seeded, await ours(5))).alert).toBe('no_reply')
    expect((await read(seeded, await ours(5, { last_message_role: 'agent', numbers_sent_at: ago(6 * HOUR) }))).alert).toBe('no_reply')
    expect((await read(seeded, await ours(8 * 24))).alert).toBeNull()

    // Details captured, or booked: nobody is waited on
    const captured = await ours(5)
    await lead(seeded, captured, { name: 'Test Person', phone: '+201012345678' })
    expect(await read(seeded, captured)).toEqual({ stage: 'details_captured', alert: null })
  })

  it('upset comes before waiting, and needs_team before upset', async () => {
    const seeded = await seedClient()
    const waiting = { last_message_role: 'user', last_message_at: ago(HOUR) }
    expect((await read(seeded, await conversation(seeded, { ...waiting, upset_since: ago(HOUR), upset_message_seq: 1 }))).alert).toBe('upset')
    expect((await read(seeded, await conversation(seeded, { ...waiting, upset_since: ago(HOUR), upset_message_seq: 1, needs_human_since: ago(HOUR), needs_human_reason: 'no_answer' }))).alert).toBe('needs_team')
  })
})

describe('the filter and the counts are the database’s, for the conversations the user can see', () => {
  it('filters by stage and by alert in the query, and counts each, leaving out comment threads and other organisations', async () => {
    const seeded = await seedClient()
    const other = await seedClient()
    const booked = await conversation(seeded)
    await lead(seeded, booked, { name: 'Test Person', phone: '+201012345678', status: 'appointment_booked' })
    const waiting = await conversation(seeded, { last_message_role: 'user', last_message_at: ago(HOUR) })
    const waitingToo = await conversation(seeded, { last_message_role: 'user', last_message_at: ago(2 * HOUR), numbers_sent_at: ago(3 * HOUR) })
    await conversation(seeded, { status: 'closed' })
    await conversation(seeded, { thread: 'comments', last_message_role: 'user', last_message_at: ago(HOUR) })
    await conversation(other, { last_message_role: 'user', last_message_at: ago(HOUR) })

    const admin = await createUser('org_admin', seeded.organizationId, 'Org Admin')
    const db = userClient(admin.id)

    const byAlert = await db.from('conversations').select('id').neq('thread', 'comments').eq('conversation_alert', 'waiting')
    expect(byAlert.error).toBeNull()
    expect(byAlert.data!.map((row) => row.id).sort()).toEqual([waiting, waitingToo].sort())

    const byStage = await db.from('conversations').select('id').neq('thread', 'comments').eq('conversation_stage', 'booked')
    expect(byStage.data!.map((row) => row.id)).toEqual([booked])

    const { data, error } = await db.rpc('conversation_status_counts')
    expect(error).toBeNull()
    const counts = Object.fromEntries((data as { kind: string; key: string; conversations: number | string }[]).map((row) => [`${row.kind}.${row.key}`, Number(row.conversations)]))
    expect(counts).toEqual({ 'all.all': 4, 'stage.booked': 1, 'stage.enquiry': 1, 'stage.numbers_sent': 1, 'alert.waiting': 2 })

    const scoped = await db.rpc('conversation_status_counts', { p_client_id: other.clientId })
    expect(scoped.data).toEqual([{ kind: 'all', key: 'all', conversations: 0 }])
  })
})

describe('the upset alert: raised by the analysis, cleared by a person', () => {
  async function say(seeded: Seeded, conversationId: string) {
    const { data, error } = await seeded.supabase.from('messages').insert({ conversation_id: conversationId, role: 'user', content: 'test message' }).select('id, seq').single<{ id: string; seq: number }>()
    if (error) throw new Error(error.message)
    return data
  }
  const state = async (seeded: Seeded, id: string) => {
    const { data } = await seeded.supabase
      .from('conversations')
      .select('upset_since, upset_message_seq, upset_cleared_through_seq, upset_cleared_by, upset_cleared_at')
      .eq('id', id)
      .single<{ upset_since: string | null; upset_message_seq: number | null; upset_cleared_through_seq: number | null; upset_cleared_by: string | null; upset_cleared_at: string | null }>()
    return data!
  }

  it('is raised for the message that showed it, cleared with who and when, and not raised again by that message', async () => {
    const seeded = await seedClient()
    const id = await conversation(seeded)
    const first = await say(seeded, id)

    await raiseUpset(seeded.supabase, id, first.id)
    expect(await state(seeded, id)).toMatchObject({ upset_message_seq: first.seq, upset_cleared_through_seq: null })
    expect((await read(seeded, id)).alert).toBe('upset')

    // A second reading while it stands does not move it
    const second = await say(seeded, id)
    await raiseUpset(seeded.supabase, id, second.id)
    expect((await state(seeded, id)).upset_message_seq).toBe(first.seq)

    const admin = await createUser('org_admin', seeded.organizationId, 'Org Admin')
    const cleared = await userClient(admin.id).rpc('clear_conversation_upset', { p_conversation_id: id })
    expect(cleared.error).toBeNull()
    expect(cleared.data).toBe(true)
    const after = await state(seeded, id)
    expect(after).toMatchObject({ upset_since: null, upset_message_seq: null, upset_cleared_through_seq: second.seq, upset_cleared_by: admin.id })
    expect(after.upset_cleared_at).not.toBeNull()
    // Waiting, now: the customer wrote last. The upset alert is gone
    expect((await read(seeded, id)).alert).not.toBe('upset')

    // The analysis of a message written before the clear finishes late: nothing is raised
    await raiseUpset(seeded.supabase, id, first.id)
    await raiseUpset(seeded.supabase, id, second.id)
    expect((await state(seeded, id)).upset_since).toBeNull()

    // A new message can raise it again
    const third = await say(seeded, id)
    await raiseUpset(seeded.supabase, id, third.id)
    expect(await state(seeded, id)).toMatchObject({ upset_message_seq: third.seq, upset_cleared_through_seq: second.seq })

    // Clearing twice: the second finds nothing
    const db = userClient(admin.id)
    expect((await db.rpc('clear_conversation_upset', { p_conversation_id: id })).data).toBe(true)
    expect((await db.rpc('clear_conversation_upset', { p_conversation_id: id })).data).toBe(false)
  })

  it('never throws, and does nothing without a message to tie it to', async () => {
    const seeded = await seedClient()
    const id = await conversation(seeded)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(raiseUpset(seeded.supabase, id, null)).resolves.toBeUndefined()
    await expect(raiseUpset(seeded.supabase, id, crypto.randomUUID())).resolves.toBeUndefined()
    expect((await state(seeded, id)).upset_since).toBeNull()
    vi.restoreAllMocks()
  })
})
