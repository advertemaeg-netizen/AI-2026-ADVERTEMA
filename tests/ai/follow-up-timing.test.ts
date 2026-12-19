import { describe, expect, it } from 'vitest'
import { FOLLOW_UP, followUpDue, isQuiet, localTime, quietStart, type FollowUpState } from '@/lib/follow-up-timing'

/** When a follow-up may go: the window, the two timings, the night, the count, the day the switch went on */

const CAIRO = 'Africa/Cairo'
// Cairo is UTC+2 in December: 08:00Z is 10:00 there
const at = (iso: string) => new Date(iso)
const MIN = 60_000
const HOUR = 60 * MIN

const state = (over: Partial<FollowUpState>): FollowUpState => ({
  now: at('2026-12-20T10:00:00Z'),
  customerAt: at('2026-12-20T08:00:00Z'),
  lastRealReplyAt: at('2026-12-20T08:01:00Z'),
  delayMinutes: 60,
  secondEnabled: false,
  enabledAt: null,
  first: null,
  secondClaimed: false,
  sentLastDay: 0,
  timeZone: CAIRO,
  ...over,
})

describe('the hour where the business is', () => {
  it('reads Cairo, and an unknown timezone as Cairo', () => {
    expect(localTime(at('2026-12-20T20:30:00Z'), CAIRO)).toEqual({ hour: 22, minute: 30 })
    expect(localTime(at('2026-12-20T20:30:00Z'), 'Not/AZone')).toEqual({ hour: 22, minute: 30 })
  })
  it('quiet from 22:00 to 09:00', () => {
    expect(isQuiet(at('2026-12-20T19:59:00Z'), CAIRO)).toBe(false) // 21:59
    expect(isQuiet(at('2026-12-20T20:00:00Z'), CAIRO)).toBe(true) // 22:00
    expect(isQuiet(at('2026-12-21T06:59:00Z'), CAIRO)).toBe(true) // 08:59
    expect(isQuiet(at('2026-12-21T07:00:00Z'), CAIRO)).toBe(false) // 09:00
  })
  it('the 22:00 that began them, before and after midnight', () => {
    expect(quietStart(at('2026-12-20T21:30:00Z'), CAIRO).toISOString()).toBe('2026-12-20T20:00:00.000Z')
    expect(quietStart(at('2026-12-21T03:15:00Z'), CAIRO).toISOString()).toBe('2026-12-20T20:00:00.000Z')
  })
})

describe('the first follow-up', () => {
  it('goes once the client’s delay has passed since the assistant’s last real reply, and not before', () => {
    expect(followUpDue(state({ now: at('2026-12-20T09:00:00Z') }))).toEqual({ not: 'wait' })
    expect(followUpDue(state({ now: at('2026-12-20T09:01:00Z') }))).toEqual({ send: 1 })
    expect(followUpDue(state({ delayMinutes: 30, now: at('2026-12-20T08:31:00Z') }))).toEqual({ send: 1 })
    expect(followUpDue(state({ delayMinutes: 180, now: at('2026-12-20T11:00:00Z') }))).toEqual({ not: 'wait' })
  })

  it('due in the night, it waits for 09:00 and goes then if the window still allows', () => {
    // The customer wrote at 21:00 Cairo, answered at once: due at 22:01, in quiet hours
    const night = { customerAt: at('2026-12-20T19:00:00Z'), lastRealReplyAt: at('2026-12-20T19:01:00Z') }
    expect(followUpDue(state({ ...night, now: at('2026-12-20T20:05:00Z') }))).toEqual({ not: 'wait' })
    expect(followUpDue(state({ ...night, now: at('2026-12-21T06:55:00Z') }))).toEqual({ not: 'wait' })
    expect(followUpDue(state({ ...night, now: at('2026-12-21T07:00:00Z') }))).toEqual({ send: 1 })
  })

  it('the 24 hours, less the 30 minutes that must be left', () => {
    const customerAt = at('2026-12-20T08:00:00Z')
    const far = { customerAt, lastRealReplyAt: at('2026-12-20T08:01:00Z') }
    const edge = customerAt.getTime() + FOLLOW_UP.WINDOW_HOURS * HOUR - FOLLOW_UP.MIN_WINDOW_LEFT_MINUTES * MIN
    expect(followUpDue(state({ ...far, now: new Date(edge) }))).toEqual({ send: 1 })
    expect(followUpDue(state({ ...far, now: new Date(edge + MIN) }))).toEqual({ not: 'window' })
    expect(followUpDue(state({ ...far, now: at('2026-12-21T09:00:00Z') }))).toEqual({ not: 'window' })
  })

  it('never a fourth in 24 hours', () => {
    expect(followUpDue(state({ sentLastDay: 2 }))).toEqual({ send: 1 })
    expect(followUpDue(state({ sentLastDay: 3 }))).toEqual({ not: 'day_limit' })
  })
})

describe('the second follow-up', () => {
  // The customer wrote at 12:00 Cairo; the first went at 13:01
  const second = { customerAt: at('2026-12-20T10:00:00Z'), lastRealReplyAt: at('2026-12-20T10:01:00Z'), first: { sent: true, at: at('2026-12-20T11:01:00Z') }, secondEnabled: true }

  it('only if the client turned it on, the first was sent, and none was claimed', () => {
    const due = at('2026-12-21T07:00:00Z') // 21 hours after: 09:00 Cairo
    expect(followUpDue(state({ ...second, now: due }))).toEqual({ send: 2 })
    expect(followUpDue(state({ ...second, now: due, secondEnabled: false }))).toEqual({ not: 'second_off' })
    expect(followUpDue(state({ ...second, now: due, first: { sent: false, at: at('2026-12-20T11:01:00Z') } }))).toEqual({ not: 'first_not_sent' })
    expect(followUpDue(state({ ...second, now: due, secondClaimed: true }))).toEqual({ not: 'done' })
  })

  it('21 hours after the customer’s last message, and at least 6 hours after the first', () => {
    expect(followUpDue(state({ ...second, now: at('2026-12-21T06:59:00Z') }))).toEqual({ not: 'wait' })
    // A first that went late (07:30 Cairo the next day is in the night, so: a customer at 14:00, first at 08:59Z + …)
    const late = { ...second, customerAt: at('2026-12-20T12:00:00Z'), first: { sent: true, at: at('2026-12-21T07:30:00Z') } }
    // 21 hours after is 09:00Z; six hours after the first is 13:30Z, which is past the window's last half hour (11:30Z)
    expect(followUpDue(state({ ...late, now: at('2026-12-21T09:00:00Z') }))).toEqual({ not: 'wait' })
    expect(followUpDue(state({ ...late, now: at('2026-12-21T11:31:00Z') }))).toEqual({ not: 'window' })
  })

  it('due in the night, it goes just before 22:00 instead when that is six hours after the first, and never in the morning', () => {
    // The customer wrote at 02:30 Cairo (00:30Z), first sent at 09:00 Cairo (07:00Z): 21 hours after is 23:30 Cairo, in the night
    const nightly = { ...second, customerAt: at('2026-12-20T00:30:00Z'), lastRealReplyAt: at('2026-12-20T00:31:00Z'), first: { sent: true, at: at('2026-12-20T07:00:00Z') } }
    expect(followUpDue(state({ ...nightly, now: at('2026-12-20T19:30:00Z') }))).toEqual({ not: 'wait' }) // 21:30
    expect(followUpDue(state({ ...nightly, now: at('2026-12-20T19:46:00Z') }))).toEqual({ send: 2 }) // 21:46
    expect(followUpDue(state({ ...nightly, now: at('2026-12-20T20:00:00Z') }))).toEqual({ not: 'quiet_hours' }) // 22:00: gone
  })

  it('due in the night with the first less than six hours before 22:00: not sent at all', () => {
    // First sent at 17:00 Cairo (15:00Z): six hours after is 23:00, inside the night
    const tooClose = { ...second, customerAt: at('2026-12-20T00:30:00Z'), lastRealReplyAt: at('2026-12-20T00:31:00Z'), first: { sent: true, at: at('2026-12-20T15:00:00Z') } }
    expect(followUpDue(state({ ...tooClose, now: at('2026-12-20T19:50:00Z') }))).toEqual({ not: 'quiet_hours' })
  })

  it('a customer who wrote before the client switched follow-ups on gets the first only', () => {
    const due = at('2026-12-21T07:00:00Z')
    expect(followUpDue(state({ ...second, now: due, enabledAt: at('2026-12-20T10:30:00Z') }))).toEqual({ not: 'before_activation' })
    expect(followUpDue(state({ ...second, now: due, enabledAt: at('2026-12-20T09:00:00Z') }))).toEqual({ send: 2 })
    // The first is not held back by it
    expect(followUpDue(state({ now: at('2026-12-20T09:01:00Z'), enabledAt: at('2026-12-20T08:30:00Z') }))).toEqual({ send: 1 })
  })
})
