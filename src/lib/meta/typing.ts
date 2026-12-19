import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { channelCredentials, GRAPH, INSTAGRAM_GRAPH } from '@/lib/meta/send'

/**
 * SEEN, TYPING, AND A PAUSE BEFORE THE REPLY (19 December 2026).
 *
 * A person answering a message reads it, types, and sends. A reply that
 * arrives the instant the message does reads as software. After an inbound
 * message is accepted and a reply is on its way:
 *
 *   Messenger   POST {page-id}/messages, sender_action mark_seen, then typing_on
 *   Instagram   the same on {ig-id}/messages (Meta added both to the Instagram
 *               messaging API on 16 September 2025)
 *   WhatsApp    one call: status read + typing_indicator {type: text} on the
 *               inbound wamid. The Cloud API shows it until the reply is sent, or
 *               25 seconds
 *
 * A failed sender action NEVER blocks or fails the reply: it is one request
 * with a short timeout, no retry, its outcome logged by channel id and
 * status code only (never a recipient, a message id or a token), and the
 * function never throws.
 *
 * THE PAUSE. replyDelay() is how long to wait, after the model has finished,
 * before sending: 1200 ms + 35 ms a character, between 2 and 6 seconds, less
 * what generating already took, and none at all if waiting would take the
 * time since the message past 20 seconds. BOT_TYPING_DELAY_MAX_MS is the upper
 * bound (default 6000); 0 turns the pause off. BOT_TYPING_INDICATOR=off turns
 * the sender actions off (the tests do: they count every call to Meta).
 * Only the bot's replies to a person's direct message are given this: never
 * a comment reply and never a staff message (neither passes through here).
 */
const TIMEOUT_MS = 4_000
const MIN_DELAY_MS = 2_000
const DEFAULT_MAX_DELAY_MS = 6_000
const BASE_MS = 1_200
const PER_CHARACTER_MS = 35
/** Nothing is waited for past this long since the message arrived */
export const LONGEST_WAIT_MS = 20_000

export type TypingPlatform = 'whatsapp' | 'messenger' | 'instagram'

export function indicatorsOn() {
  return process.env.BOT_TYPING_INDICATOR !== 'off'
}

/** The upper bound of the pause: BOT_TYPING_DELAY_MAX_MS, 6000 when unset or not a number, 0 for none */
export function maxDelayMs() {
  const raw = process.env.BOT_TYPING_DELAY_MAX_MS
  if (raw === undefined || raw.trim() === '') return DEFAULT_MAX_DELAY_MS
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_MAX_DELAY_MS
}

/**
 * How long to wait before sending a reply of this length, given when the
 * inbound message was taken up and what generating the reply has used.
 */
export function replyDelay(characters: number, elapsedMs: number, max = maxDelayMs()): number {
  if (max <= 0) return 0
  const target = Math.min(Math.max(BASE_MS + PER_CHARACTER_MS * characters, MIN_DELAY_MS), max)
  const wait = Math.max(0, target - elapsedMs)
  return elapsedMs + wait > LONGEST_WAIT_MS ? 0 : wait
}

async function post(url: string, token: string, body: Record<string, unknown>, channelId: string, action: string) {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!response.ok) console.warn('[meta/typing] refused', { channelId, action, status: response.status })
  } catch (cause) {
    console.warn('[meta/typing] request failed', { channelId, action, cause: cause instanceof Error ? cause.name : String(cause) })
  }
}

/**
 * Marks the person's message seen and shows that the business is typing.
 * Resolves when both have been tried; never rejects. `to` is the person (a
 * PSID or an Instagram-scoped id), `messageId` the inbound message (WhatsApp
 * needs it).
 */
export async function showTyping({
  supabase,
  platform,
  channelId,
  to,
  messageId,
  seen = true,
}: {
  supabase: SupabaseClient
  platform: TypingPlatform
  channelId: string
  to: string
  messageId: string
  /** false: typing only. A follow-up answers no new message, so there is nothing to mark seen */
  seen?: boolean
}): Promise<void> {
  if (!indicatorsOn()) return
  try {
    const { token, businessId } = await channelCredentials(supabase, channelId)
    if (!token || !businessId) return
    if (platform === 'whatsapp') {
      await post(`${GRAPH}/${businessId}/messages`, token, { messaging_product: 'whatsapp', status: 'read', message_id: messageId, typing_indicator: { type: 'text' } }, channelId, 'read_typing')
      return
    }
    const url = `${platform === 'instagram' ? INSTAGRAM_GRAPH : GRAPH}/${businessId}/messages`
    if (seen) await post(url, token, { recipient: { id: to }, sender_action: 'mark_seen' }, channelId, 'mark_seen')
    await post(url, token, { recipient: { id: to }, sender_action: 'typing_on' }, channelId, 'typing_on')
  } catch (cause) {
    console.warn('[meta/typing] failed', { channelId, cause: cause instanceof Error ? cause.name : String(cause) })
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
