import { normalizePhone, phoneLikeRuns } from '@/lib/phone'

/**
 * "BOOKING NUMBERS SENT", DETECTED IN CODE (19 December 2026). The stage of a
 * conversation moves to numbers_sent when the assistant's reply carried one
 * of the business's own phone numbers: a phone-like number that is in the
 * reply AND in the prompt the model was given (the business's instructions,
 * description and knowledge excerpts are where its numbers live; they are not
 * stored anywhere as data) and is NOT the customer's own.
 *
 * No model is asked: a flag from the model could say numbers were sent when
 * none were. What this cannot tell is a booking line from any other number
 * of the business; and a short hotline (five digits) is not read as a number
 * at all, because a price reads the same.
 *
 * Numbers are compared as numbers, not as text: "010 1234 5678",
 * "01012345678" and "+20 101 234 5678" are one.
 */

/** One comparable form per number: E.164 for an Egyptian mobile or an international number, otherwise its digits */
const comparable = (run: string) => normalizePhone(run) ?? run.replace(/\D/g, '').replace(/^00/, '')

// 20261013, 13102026: a date written with separators reads as a run of eight digits
const DATE_DIGITS = /^(?:20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|(?:0[1-9]|[12]\d|3[01])(?:0[1-9]|1[0-2])20\d{2})$/

function numbersIn(text: string): Set<string> {
  return new Set(
    phoneLikeRuns(text)
      .filter((run) => !DATE_DIGITS.test(run.replace(/\D/g, '')))
      .map(comparable)
  )
}

/**
 * Whether the reply carries a number of the business's.
 * `customerNumbers`: everything that is or may be the customer's own, in any
 * form (what they wrote, the number on record, the number they write from).
 */
export function replyCarriesBusinessNumber(reply: string, promptGiven: string, customerNumbers: (string | null | undefined)[]): boolean {
  const inReply = numbersIn(reply)
  if (inReply.size === 0) return false
  const inPrompt = numbersIn(promptGiven)
  const theirs = new Set(customerNumbers.flatMap((value) => (value ? [...numbersIn(value), comparable(value)] : [])))
  return [...inReply].some((number) => inPrompt.has(number) && !theirs.has(number))
}
