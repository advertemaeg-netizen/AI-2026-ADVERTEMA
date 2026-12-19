import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { BOT_HISTORY_LIMIT, buildSystemPrompt, loadBotSettings } from '@/lib/ai/bot'
import { loadBookingBranches, type BookingBranch } from '@/lib/ai/branches'
import { withoutSpacedDashes } from '@/lib/ai/dashes'
import { generateReply, replyModel, type ChatTurn } from '@/lib/ai/provider'
import type { JsonSchema } from '@/lib/ai/providers/types'
import { FOLLOW_UP, followUpDue, type NotDue } from '@/lib/follow-up-timing'
import { sendFollowUpMessage } from '@/lib/meta/inbound'
import { checkClientLimit } from '@/lib/subscription-limits'
import type { BotSettingsInput } from '@/lib/types/bot-settings'
import { fitsChannel } from '@/lib/types/conversations'
import { errorForLog } from '@/lib/log'

/**
 * THE AUTOMATIC FOLLOW-UP ON MESSENGER AND INSTAGRAM (19 December 2026).
 *
 * A customer asked, the assistant answered, and the customer went quiet
 * before leaving their details. For a client who switched it on, the
 * assistant sends a short follow-up it writes itself: at most two per
 * customer message, only inside Meta's 24 hours, never in the night.
 *
 * NOTHING IS PLANNED. A host cron calls the job's route every five minutes
 * (app/api/jobs/follow-ups, deploy/follow-up-cron.sh); each run reads what is
 * there now and decides now. A customer who replied is simply no longer a
 * candidate: there is nothing to cancel.
 *
 * NEVER TWICE. A follow-up is CLAIMED by inserting its row
 * (conversation_follow_ups: unique on the conversation, the customer's last
 * message and the number) BEFORE the model is asked and before anything is
 * sent. A second run, or two at once, cannot insert it again. A crash after
 * the claim means that follow-up is never sent: a missed follow-up is
 * nothing, a doubled one is a business nagging a customer.
 *
 * EVERY STOP RULE IS READ AT SEND TIME, from rows read in this run, and the
 * last of them inside the database: the message is written by
 * insert_bot_reply against the customer's last message, which refuses it if
 * they, or a person at the business, wrote while the model was thinking.
 *
 * WHAT IT COSTS: one model call per follow-up decided (ai_usage, operation
 * follow_up), and one message of the plan per follow-up SENT. A follow-up the
 * model declines costs the call and no message.
 *
 * NEVER LOGGED: the customer, the text. The route answers counts.
 */

const SOURCE = 'follow-up'
/** How many candidates one run looks at, oldest first: the rest wait five minutes */
const MAX_CANDIDATES = 500

/** The owner's text. `{number}` and `{of}` are filled in */
export const FOLLOW_UP_INSTRUCTION = `You are deciding whether to send one short follow-up to a customer who stopped answering.
Return follow_up=false when the customer ended the conversation (thanks or goodbye that closes it), declined, said they will call or come back themselves, asked not to be contacted, when your last message left nothing open to answer, or when you would only repeat an earlier follow-up.
Otherwise write one message of one or two short sentences that picks up the customer's own topic and makes it easy to answer: one helpful detail or one easy question. No pressure, no urgency, no offer or price the business information does not contain. Do not greet again. Do not say you are following up or checking in, and do not mention that time has passed. Never ask about or refer to the customer's health or condition: stay on the practical next step. If this is the second follow-up, use different wording and make it easy to close: the team can call, or they can write any time. All style rules apply.

This is follow-up number {number}. For this turn only, ignore the answer format described earlier: answer as JSON with exactly two fields, "follow_up" (true or false) and "text" (the message; an empty string when follow_up is false). Report no contact and no appointment.`

const FOLLOW_UP_SCHEMA = {
  type: 'object',
  properties: { follow_up: { type: 'boolean' }, text: { type: 'string' } },
  required: ['follow_up', 'text'],
} satisfies JsonSchema

const answerSchema = z.object({ follow_up: z.boolean(), text: z.string().nullish().catch(null) })

/** What stands in for the customer's turn, so the model is asked something: they wrote nothing */
const SILENCE_TURN = '(The customer has not written since your last message. Decide now.)'

type Candidate = {
  id: string
  client_id: string
  contact_identifier: string | null
  status: string
  thread: string
  auto_reply_enabled: boolean
  needs_human_since: string | null
  upset_since: string | null
  last_message_role: string | null
  stage: string | null
  channel: { id: string; type: string; is_active: boolean } | null
  client: { name: string; industry: string | null; description: string | null; status: string; organizations: { is_active: boolean } | null } | null
}

type Row = { id: string; seq: number; role: string; content: string; created_at: string; metadata: Record<string, unknown> | null }

/** Why a conversation gets no follow-up, whatever the hour: every rule the owner listed, by name */
export type StopReason =
  | 'switch_off'
  | 'not_messenger_or_instagram'
  | 'not_private_thread'
  | 'closed'
  | 'person_has_it'
  | 'needs_team'
  | 'upset'
  | 'not_live'
  | 'customer_replied'
  | 'details_or_booked'
  | 'last_not_a_reply'
  | 'nothing_to_follow'
  | 'limit_reached'
  | 'no_recipient'

export type FollowUpRun = {
  candidates: number
  sent: number
  declined: number
  stopped: Partial<Record<StopReason, number>>
  notDue: Partial<Record<NotDue, number>>
  skipped: Record<string, number>
  failed: Record<string, number>
  /** The per-run or per-client cap was reached: the rest wait for the next run */
  capped: boolean
}

const bump = (counts: Record<string, number | undefined>, key: string) => {
  counts[key] = (counts[key] ?? 0) + 1
}

const isReaction = (row: Row) => [row.metadata?.whatsapp_type, row.metadata?.messenger_type, row.metadata?.instagram_type].includes('reaction')
/** The assistant's own model-written text: a reply, or an earlier follow-up. Not a fixed notice, not the service-down fallback */
const isModelWritten = (row: Row) => row.role === 'assistant' && typeof row.metadata?.model === 'string' && row.metadata.notice === undefined && row.metadata.fallback === undefined
const isFollowUp = (row: Row) => row.metadata?.follow_up !== undefined

/** The rules that need only the conversation's own row and its channel and client */
export function stopRule(candidate: Candidate, enabled: boolean): StopReason | null {
  if (!enabled) return 'switch_off'
  if (candidate.channel?.type !== 'facebook' && candidate.channel?.type !== 'instagram') return 'not_messenger_or_instagram'
  if (candidate.thread !== 'dm') return 'not_private_thread'
  if (candidate.status === 'closed') return 'closed'
  if (!candidate.auto_reply_enabled) return 'person_has_it'
  if (candidate.needs_human_since) return 'needs_team'
  if (candidate.upset_since) return 'upset'
  if (!candidate.channel.is_active || candidate.client?.status !== 'active' || candidate.client.organizations?.is_active !== true) return 'not_live'
  if (candidate.last_message_role === 'user') return 'customer_replied'
  if (candidate.stage === 'details_captured' || candidate.stage === 'booked') return 'details_or_booked'
  if (candidate.last_message_role !== 'assistant') return 'last_not_a_reply'
  if (!candidate.contact_identifier) return 'no_recipient'
  return null
}

type ClientSetup = { settings: BotSettingsInput; enabledAt: Date | null; branches: BookingBranch[]; timeZone: string; limitReached: boolean | null; sent: number }

export async function runFollowUps({
  supabase,
  now = new Date(),
  clientId,
}: {
  supabase: SupabaseClient
  now?: Date
  /** One client only: for a test, or to run it by hand for one business. The job's route runs every client */
  clientId?: string
}): Promise<FollowUpRun> {
  const run: FollowUpRun = { candidates: 0, sent: 0, declined: 0, stopped: {}, notDue: {}, skipped: {}, failed: {}, capped: false }

  // The clients who switched it on, and when
  const { data: switched, error: switchError } = await supabase.from('bot_settings').select('client_id, follow_up_enabled_at').eq('follow_up_enabled', true).returns<{ client_id: string; follow_up_enabled_at: string | null }[]>()
  if (switchError) throw switchError
  if (switched.length === 0) return run
  const enabledAt = new Map(switched.filter((row) => !clientId || row.client_id === clientId).map((row) => [row.client_id, row.follow_up_enabled_at ? new Date(row.follow_up_enabled_at) : null]))
  if (enabledAt.size === 0) return run

  // Coarse on purpose: we wrote last, inside the window. Every rule is applied below, by name
  const { data: candidates, error } = await supabase
    .from('conversations')
    .select(
      'id, client_id, contact_identifier, status, thread, auto_reply_enabled, needs_human_since, upset_since, last_message_role, stage:conversation_stage, channel:channels(id, type, is_active), client:clients(name, industry, description, status, organizations(is_active))'
    )
    .in('client_id', [...enabledAt.keys()])
    .eq('last_message_role', 'assistant')
    .gte('last_message_at', new Date(now.getTime() - FOLLOW_UP.WINDOW_HOURS * 3_600_000).toISOString())
    .order('last_message_at', { ascending: true })
    .limit(MAX_CANDIDATES)
    .returns<Candidate[]>()
  if (error) throw error
  run.candidates = candidates.length

  const setups = new Map<string, ClientSetup>()
  const setupFor = async (clientId: string): Promise<ClientSetup> => {
    const known = setups.get(clientId)
    if (known) return known
    const [settings, branches, { data: branch }] = await Promise.all([
      loadBotSettings(supabase, clientId),
      loadBookingBranches(supabase, clientId, now).catch(() => [] as BookingBranch[]),
      supabase.from('branches').select('timezone').eq('client_id', clientId).order('created_at', { ascending: true }).limit(1).maybeSingle<{ timezone: string | null }>(),
    ])
    const setup: ClientSetup = { settings, enabledAt: enabledAt.get(clientId) ?? null, branches, timeZone: branch?.timezone || 'Africa/Cairo', limitReached: null, sent: 0 }
    setups.set(clientId, setup)
    return setup
  }

  for (const candidate of candidates) {
    if (run.sent >= FOLLOW_UP.MAX_SENDS_PER_RUN) {
      run.capped = true
      break
    }
    try {
      await consider(supabase, candidate, now, run, setupFor)
    } catch (cause) {
      bump(run.failed, 'error')
      console.error(`[${SOURCE}] a conversation's follow-up failed`, { conversationId: candidate.id, error: errorForLog(cause) })
    }
  }
  console.info(`[${SOURCE}]`, JSON.stringify(run))
  return run
}

async function consider(supabase: SupabaseClient, candidate: Candidate, now: Date, run: FollowUpRun, setupFor: (clientId: string) => Promise<ClientSetup>) {
  const setup = await setupFor(candidate.client_id)
  // The settings as they are now: a switch turned off since the list was read stops it
  const stop = stopRule(candidate, setup.settings.follow_up_enabled)
  if (stop) return bump(run.stopped, stop)
  if (setup.sent >= FOLLOW_UP.MAX_SENDS_PER_CLIENT_PER_RUN) {
    run.capped = true
    return
  }
  const channel = candidate.channel as { id: string; type: 'facebook' | 'instagram'; is_active: boolean }

  // The conversation as it stands, newest first
  const { data: newest, error } = await supabase
    .from('messages')
    .select('id, seq, role, content, created_at, metadata')
    .eq('conversation_id', candidate.id)
    .in('role', ['user', 'assistant', 'agent'])
    .order('seq', { ascending: false })
    .limit(BOT_HISTORY_LIMIT)
    .returns<Row[]>()
  if (error) throw error
  const last = newest[0]
  // The last word must be the assistant's own: a reply it wrote, or its first follow-up. A fixed notice does not count
  if (!last || !isModelWritten(last)) return bump(run.stopped, last?.role === 'user' ? 'customer_replied' : last?.role === 'agent' ? 'person_has_it' : 'last_not_a_reply')
  const customer = newest.find((row) => row.role === 'user' && !isReaction(row))
  if (!customer) return bump(run.stopped, 'nothing_to_follow')
  const since = newest.filter((row) => row.seq > customer.seq)
  if (since.some((row) => row.role === 'agent')) return bump(run.stopped, 'person_has_it')
  // The customer asked and the assistant answered: a real reply after their message, not only a notice
  const realReply = since.find((row) => isModelWritten(row) && !isFollowUp(row))
  if (!realReply) return bump(run.stopped, 'nothing_to_follow')

  const [{ data: claimed, error: claimedError }, { count: sentLastDay, error: countError }] = await Promise.all([
    supabase.from('conversation_follow_ups').select('number, outcome, completed_at, created_at').eq('conversation_id', candidate.id).eq('customer_message_seq', customer.seq).returns<{ number: number; outcome: string | null; completed_at: string | null; created_at: string }[]>(),
    supabase.from('conversation_follow_ups').select('id', { count: 'exact', head: true }).eq('conversation_id', candidate.id).eq('outcome', 'sent').gte('created_at', new Date(now.getTime() - 24 * 3_600_000).toISOString()),
  ])
  if (claimedError) throw claimedError
  if (countError) throw countError
  const first = claimed.find((row) => row.number === 1)

  const due = followUpDue({
    now,
    customerAt: new Date(customer.created_at),
    lastRealReplyAt: new Date(realReply.created_at),
    delayMinutes: setup.settings.follow_up_first_delay_minutes,
    secondEnabled: setup.settings.follow_up_second,
    enabledAt: setup.enabledAt,
    first: first ? { sent: first.outcome === 'sent', at: new Date(first.completed_at ?? first.created_at) } : null,
    secondClaimed: claimed.some((row) => row.number === 2),
    sentLastDay: sentLastDay ?? 0,
    timeZone: setup.timeZone,
  })
  if ('not' in due) return bump(run.notDue, due.not)

  // The plan: asked once per client per run. A follow-up is a message of the plan
  if (setup.limitReached === null) {
    const check = await checkClientLimit(supabase, candidate.client_id, 'messages')
    setup.limitReached = !check || !check.allowed
  }
  if (setup.limitReached) return bump(run.stopped, 'limit_reached')

  // THE CLAIM, before the model is asked and before anything is sent
  const { data: claim, error: claimError } = await supabase
    .from('conversation_follow_ups')
    .insert({ conversation_id: candidate.id, client_id: candidate.client_id, number: due.send, customer_message_seq: customer.seq })
    .select('id')
    .maybeSingle<{ id: string }>()
  if (claimError) {
    // Another run has it: that is the unique key doing its work
    if (claimError.code === '23505') return bump(run.skipped, 'claimed_elsewhere')
    throw claimError
  }
  if (!claim) return bump(run.skipped, 'claimed_elsewhere')
  const finish = async (outcome: 'sent' | 'skipped' | 'failed', reason: string | null, messageId: string | null = null) => {
    const { error: finishError } = await supabase.from('conversation_follow_ups').update({ outcome, reason, message_id: messageId, completed_at: new Date().toISOString() }).eq('id', claim.id)
    if (finishError) console.error(`[${SOURCE}] recording a follow-up's outcome failed`, { conversationId: candidate.id, outcome, error: errorForLog(finishError) })
  }

  let decided: z.infer<typeof answerSchema>
  try {
    const history: ChatTurn[] = [...newest].reverse().map((row) => ({ role: row.role === 'user' ? ('user' as const) : ('assistant' as const), content: row.content }))
    const text = await generateReply({
      systemPrompt: `${buildSystemPrompt(candidate.client!, setup.settings, [], now, null, false, setup.branches, channel.type === 'instagram' ? 'instagram' : 'messenger')}\n\n${FOLLOW_UP_INSTRUCTION.replace('{number}', String(due.send))}`,
      history: [...history, { role: 'user', content: SILENCE_TURN }],
      temperature: setup.settings.temperature,
      responseSchema: FOLLOW_UP_SCHEMA,
      usage: { operation: 'follow_up', clientId: candidate.client_id, conversationId: candidate.id },
    })
    decided = answerSchema.parse(JSON.parse(text))
  } catch (cause) {
    console.error(`[${SOURCE}] deciding a follow-up failed`, { conversationId: candidate.id, error: cause instanceof Error ? cause.name : 'unknown' })
    bump(run.failed, 'model_error')
    return finish('failed', 'model_error')
  }

  const body = withoutSpacedDashes((decided.text ?? '').trim())
  if (!decided.follow_up || !body) {
    run.declined += 1
    return finish('skipped', 'model_declined')
  }
  if (!fitsChannel(channel.type, body)) {
    bump(run.skipped, 'too_long')
    return finish('skipped', 'too_long')
  }

  const sent = await sendFollowUpMessage({
    supabase,
    channel,
    conversationId: candidate.id,
    to: candidate.contact_identifier!,
    answers: customer.id,
    body,
    metadata: { model: replyModel(), follow_up: due.send },
  })
  if (sent.kind === 'withheld') {
    // They, or a person at the business, wrote while the model was thinking: nothing was written
    bump(run.skipped, 'withheld')
    return finish('skipped', `withheld_${sent.by}`)
  }
  if (sent.kind === 'error') {
    bump(run.failed, 'write_failed')
    return finish('failed', 'write_failed')
  }
  if (sent.kind === 'not_sent') {
    // Meta's "outside the window" among them: recorded on the row and here, never retried, nobody flagged
    bump(run.failed, sent.send)
    return finish('failed', sent.send, sent.messageId)
  }

  run.sent += 1
  setup.sent += 1
  await finish('sent', null, sent.messageId)
  const { error: usageError } = await supabase.rpc('consume_client_message', { p_client_id: candidate.client_id })
  if (usageError) console.error(`[${SOURCE}] counting the follow-up failed`, { conversationId: candidate.id, error: errorForLog(usageError) })
}
