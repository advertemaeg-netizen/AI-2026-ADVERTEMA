import { describe, expect, it } from 'vitest'
import ar from '../../messages/ar.json'
import { EMPTY_CONTACT, MAX_PHONE_REJECTIONS, readContact } from '@/lib/ai/contact'
import { replyLanguage } from '@/lib/ai/appointment'
import { validPhonesIn } from '@/lib/phone'

/**
 * A message that holds phone numbers (19 December 2026). Two valid mobiles in
 * one message were read as one run of 22 digits, rejected, and answered with
 * the English "That number doesn't look right" in an Arabic conversation.
 */

const read = (message: string, previous = EMPTY_CONTACT) => readContact(previous, { phone: message }, message, [message])

describe('every number in a message', () => {
  it('two valid numbers with only a space between them are two numbers, the first is the lead’s', () => {
    expect(validPhonesIn('01012345678 01112345678')).toEqual(['+201012345678', '+201112345678'])
    const { state, events } = read('01012345678 01112345678')
    expect(events.phone).toBe('stored')
    expect(state.phone).toBe('+201012345678')
    expect(state.phoneRejections).toBe(0)
  })

  it('two numbers split by a word, a dash or a comma', () => {
    expect(validPhonesIn('رقمي 01012345678 او 01112345678')).toEqual(['+201012345678', '+201112345678'])
    expect(validPhonesIn('01012345678-01112345678')).toEqual(['+201012345678', '+201112345678'])
    expect(validPhonesIn('01012345678، 01112345678')).toEqual(['+201012345678', '+201112345678'])
  })

  it('Arabic-Indic digits are read as digits', () => {
    expect(validPhonesIn('٠١٠١٢٣٤٥٦٧٨')).toEqual(['+201012345678'])
    expect(read('٠١٠١٢٣٤٥٦٧٨ ٠١١١٢٣٤٥٦٧٨').state.phone).toBe('+201012345678')
  })

  it('a number written with spaces and dashes inside it is one number', () => {
    expect(validPhonesIn('0101 234 5678')).toEqual(['+201012345678'])
    expect(validPhonesIn('010-1234-5678')).toEqual(['+201012345678'])
    expect(validPhonesIn('(0101) 2345678')).toEqual(['+201012345678'])
  })

  it('+20, 0020 and 20 forms', () => {
    expect(validPhonesIn('+201012345678')).toEqual(['+201012345678'])
    expect(validPhonesIn('00201012345678')).toEqual(['+201012345678'])
    expect(validPhonesIn('201012345678')).toEqual(['+201012345678'])
    expect(validPhonesIn('+20 101 234 5678')).toEqual(['+201012345678'])
  })

  it('another country’s number written internationally is accepted as before', () => {
    expect(validPhonesIn('+966512345678')).toEqual(['+966512345678'])
  })

  it('a valid number and an invalid one: the valid one is kept, nothing is refused', () => {
    const { state, events } = read('0101234 و 01112345678')
    expect(events.phone).toBe('stored')
    expect(state.phone).toBe('+201112345678')
  })

  it('an invalid number is refused, twice, and then the bot stops asking', () => {
    expect(validPhonesIn('0123456')).toEqual([])
    const first = read('012345678901')
    expect(first.events.phone).toBe('rejected')
    const second = read('012345678901', first.state)
    expect(second.events.phone).toBe('rejected_final')
    expect(second.state.phoneRejections).toBe(MAX_PHONE_REJECTIONS)
  })
})

describe('the language of the refusal', () => {
  it('a message that is only a number keeps the conversation’s language: Arabic stays Arabic', () => {
    expect(replyLanguage('both', '012345678901', ['عايز احجز', '012345678901'])).toBe('ar')
    expect(replyLanguage('both', '012345678901', ['I want to book', '012345678901'])).toBe('en')
    expect(replyLanguage('both', 'كلمني', [])).toBe('ar')
  })

  it('the Arabic refusal is S4, the fixed text for this path', () => {
    expect(ar.botReplies.contact.phoneInvalid).toBe('الرقم مش واضح عندي يا فندم، ممكن حضرتك تبعته تاني؟')
  })
})
