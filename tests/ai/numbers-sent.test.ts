import { describe, expect, it } from 'vitest'
import { replyCarriesBusinessNumber } from '@/lib/ai/numbers-sent'

/** "Booking numbers sent": a number in the reply that the prompt gave the model, and that is not the customer's */

const PROMPT = 'You are the assistant. To book, call 0101 234 5678 or 02 2345 6789. Closed on 2026-12-25. A visit costs 1500.'

describe('a number of the business’s in the reply', () => {
  it('is found however it is written', () => {
    expect(replyCarriesBusinessNumber('Call us on 01012345678.', PROMPT, [])).toBe(true)
    expect(replyCarriesBusinessNumber('Call us on +20 101 234 5678.', PROMPT, [])).toBe(true)
    expect(replyCarriesBusinessNumber('٠١٠١٢٣٤٥٦٧٨', PROMPT, [])).toBe(true)
    expect(replyCarriesBusinessNumber('The landline is 02-2345-6789', PROMPT, [])).toBe(true)
  })

  it('is not a number the prompt never gave', () => {
    expect(replyCarriesBusinessNumber('Call us on 01199999999.', PROMPT, [])).toBe(false)
    expect(replyCarriesBusinessNumber('We open at 9.', PROMPT, [])).toBe(false)
  })

  it('is not the customer’s own number, whether they wrote it or it is on record', () => {
    const prompt = `${PROMPT} The visitor's number on file: 01055555555.`
    expect(replyCarriesBusinessNumber('We will call you on 01055555555.', prompt, ['my number is 0105 555 5555'])).toBe(false)
    expect(replyCarriesBusinessNumber('We will call you on 01055555555.', prompt, ['+201055555555'])).toBe(false)
    expect(replyCarriesBusinessNumber('We will call you on 01055555555, or call us on 01012345678.', prompt, ['+201055555555'])).toBe(true)
  })

  it('is not a date or a price that both carry', () => {
    expect(replyCarriesBusinessNumber('We are closed on 2026-12-25.', PROMPT, [])).toBe(false)
    expect(replyCarriesBusinessNumber('A visit costs 1500.', PROMPT, [])).toBe(false)
  })
})
