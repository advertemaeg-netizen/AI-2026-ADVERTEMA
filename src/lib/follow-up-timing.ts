/**
 * WHEN A FOLLOW-UP MAY GO (19 December 2026): the numbers, and the one
 * function that applies them. No database, no clock of its own: the job
 * (src/lib/follow-up.ts) hands it what it read and the time it is.
 *
 *   THE WINDOW   Meta allows a message for 24 hours after the customer's last
 *                one. A follow-up goes only while at least 30 minutes of that
 *                are left: a send that lands a minute late is refused.
 *   THE FIRST    the assistant's last real reply plus the client's delay (30
 *                minutes, 1 hour or 3 hours).
 *   THE SECOND   only if the client turned it on and the first was SENT: 21
 *                hours after the customer's last message, and at least 6
 *                hours after the first.
 *   QUIET HOURS  22:00 to 09:00 where the business is. A first follow-up due
 *                then waits for 09:00, if the window still allows it then. A
 *                second due then goes just before 22:00 instead, if that is
 *                still 6 hours after the first, and is otherwise not sent.
 *   THE COUNT    at most 3 sent to one conversation in any 24 hours.
 *   ACTIVATION   a customer who wrote before the client switched follow-ups
 *                on gets the first only: switching on must not send two
 *                messages to everyone who wrote that day.
 *
 * AD_WINDOW_ENABLED: Meta allows 7 days, not 24 hours, after the first
 * message that follows a click on an ad. conversations.ad_started_at is
 * captured for it and NOTHING SENDS BY IT: off until a real referral has been
 * seen arrive and its shape read. Turning it on is a change here and a test.
 */
export const FOLLOW_UP = {
  WINDOW_HOURS: 24,
  MIN_WINDOW_LEFT_MINUTES: 30,
  SECOND_AFTER_CUSTOMER_HOURS: 21,
  SECOND_AFTER_FIRST_HOURS: 6,
  QUIET_FROM_HOUR: 22,
  QUIET_UNTIL_HOUR: 9,
  /** "Just before 22:00": the job runs every five minutes, so a second follow-up moved back goes in this last stretch */
  BEFORE_QUIET_MINUTES: 15,
  MAX_PER_CONVERSATION_PER_DAY: 3,
  MAX_SENDS_PER_CLIENT_PER_RUN: 10,
  MAX_SENDS_PER_RUN: 50,
  AD_WINDOW_ENABLED: false,
  AD_WINDOW_DAYS: 7,
} as const

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** The hour and minute it is at `at` where the business is. An unknown timezone reads as Cairo's */
export function localTime(at: Date, timeZone: string): { hour: number; minute: number } {
  const read = (zone: string) => {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at)
    const part = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0)
    return { hour: part('hour'), minute: part('minute') }
  }
  try {
    return read(timeZone)
  } catch {
    return read('Africa/Cairo')
  }
}

export function isQuiet(at: Date, timeZone: string): boolean {
  const { hour } = localTime(at, timeZone)
  return hour >= FOLLOW_UP.QUIET_FROM_HOUR || hour < FOLLOW_UP.QUIET_UNTIL_HOUR
}

/** The 22:00 that began the quiet hours `at` falls in. Only meaningful when isQuiet(at) */
export function quietStart(at: Date, timeZone: string): Date {
  const { hour, minute } = localTime(at, timeZone)
  const since = hour >= FOLLOW_UP.QUIET_FROM_HOUR ? (hour - FOLLOW_UP.QUIET_FROM_HOUR) * 60 + minute : (hour + 24 - FOLLOW_UP.QUIET_FROM_HOUR) * 60 + minute
  return new Date(Math.floor(at.getTime() / MINUTE) * MINUTE - since * MINUTE)
}

export type FollowUpState = {
  now: Date
  /** The customer's last message */
  customerAt: Date
  /** The assistant's last real reply after it (not a follow-up, not a notice) */
  lastRealReplyAt: Date
  delayMinutes: number
  secondEnabled: boolean
  /** When the client last switched follow-ups on; null reads as "before everything" */
  enabledAt: Date | null
  /** The first follow-up for this customer message, if one was claimed: whether it was sent, and when */
  first: { sent: boolean; at: Date } | null
  /** A second one was claimed already */
  secondClaimed: boolean
  /** Follow-ups sent to this conversation in the last 24 hours */
  sentLastDay: number
  timeZone: string
}

/** Why nothing goes now. 'wait': not yet, ask again next run. The others: not for this customer message, whatever the hour */
export type NotDue = 'wait' | 'window' | 'quiet_hours' | 'day_limit' | 'first_not_sent' | 'second_off' | 'before_activation' | 'done'

export function followUpDue(state: FollowUpState): { send: 1 | 2 } | { not: NotDue } {
  const now = state.now.getTime()
  const windowEnds = state.customerAt.getTime() + FOLLOW_UP.WINDOW_HOURS * HOUR
  if (now > windowEnds - FOLLOW_UP.MIN_WINDOW_LEFT_MINUTES * MINUTE) return { not: 'window' }
  if (state.sentLastDay >= FOLLOW_UP.MAX_PER_CONVERSATION_PER_DAY) return { not: 'day_limit' }

  if (!state.first) {
    if (now < state.lastRealReplyAt.getTime() + state.delayMinutes * MINUTE) return { not: 'wait' }
    // Due in quiet hours: it waits for 09:00, which this same test reaches if the window is still open then
    if (isQuiet(state.now, state.timeZone)) return { not: 'wait' }
    return { send: 1 }
  }

  if (state.secondClaimed) return { not: 'done' }
  if (!state.first.sent) return { not: 'first_not_sent' }
  if (!state.secondEnabled) return { not: 'second_off' }
  if (state.enabledAt && state.customerAt.getTime() < state.enabledAt.getTime()) return { not: 'before_activation' }

  const earliest = state.first.at.getTime() + FOLLOW_UP.SECOND_AFTER_FIRST_HOURS * HOUR
  const due = new Date(Math.max(state.customerAt.getTime() + FOLLOW_UP.SECOND_AFTER_CUSTOMER_HOURS * HOUR, earliest))
  if (!isQuiet(due, state.timeZone)) {
    if (now < due.getTime() || isQuiet(state.now, state.timeZone)) return { not: 'wait' }
    return { send: 2 }
  }
  // Due in quiet hours: moved back to just before they begin, never forward into the morning
  const quietBegins = quietStart(due, state.timeZone).getTime()
  if (now >= quietBegins || earliest >= quietBegins) return { not: 'quiet_hours' }
  if (now < Math.max(quietBegins - FOLLOW_UP.BEFORE_QUIET_MINUTES * MINUTE, earliest)) return { not: 'wait' }
  return { send: 2 }
}
