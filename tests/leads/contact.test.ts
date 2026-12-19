import { describe, expect, it } from 'vitest'
import ar from '../../messages/ar.json'
import { formatAppointment, type BookingOutcome } from '@/lib/ai/appointment'
import { composeReply } from '@/lib/ai/compose'
import { describeContact, EMPTY_CONTACT, readContact, validateName, type ContactState } from '@/lib/ai/contact'
import {
  DAY_ONLY_PHONE_NOT_YET_AR,
  NAME_ON_RECORD_AR,
  PARTIAL_NAME_AR,
  PHONE_GIVEN_UP_AR,
  PHONE_ON_RECORD_AR,
} from '@/lib/ai/prompts-ar'
import { displayPhone, normalizePhone, telHref, whatsappHref } from '@/lib/phone'

const T = ar.botReplies.contact

describe('one stored phone format: E.164', () => {
  it.each([
    ['01003462718'],
    ['201003462718'],
    ['+201003462718'],
    ['00201003462718'],
    ['0100 346 2718'],
    ['010-0346-2718'],
    ['(+20) 100 346 2718'],
    ['٠١٠٠٣٤٦٢٧١٨'],
  ])('reads %s as the same Egyptian mobile', (typed) => {
    expect(normalizePhone(typed)).toBe('+201003462718')
  })

  it('takes every Egyptian mobile prefix, and no other', () => {
    expect(['010', '011', '012', '015'].map((prefix) => normalizePhone(`${prefix}12345678`))).toEqual([
      '+201012345678',
      '+201112345678',
      '+201212345678',
      '+201512345678',
    ])
    expect(normalizePhone('01312345678')).toBeNull()
  })

  it('takes a number of another country written internationally', () => {
    expect(normalizePhone('+966 50 123 4567')).toBe('+966501234567')
    expect(normalizePhone('00971501234567')).toBe('+971501234567')
  })

  it.each([
    ['the number sent on the demo widget', '879995233130'],
    ['a foreign number without its +', '966501234567'],
    ['an Egyptian landline', '0225201184'],
    ['an Egyptian landline with +20', '+20225201184'],
    ['ten digits, the leading zero missing', '1003462718'],
    ['too short', '010'],
    ['too long', '010546845464131546'],
    ['an international number that is too short', '+1234567'],
    ['nothing', ''],
  ])('refuses %s', (_name, typed) => {
    expect(normalizePhone(typed)).toBeNull()
  })

  it('shows an Egyptian mobile the way it is dialled, and a foreign number as stored', () => {
    expect(displayPhone('+201003462718')).toBe('01003462718')
    expect(displayPhone('+966501234567')).toBe('+966501234567')
    // A row from before E.164
    expect(displayPhone('01003462718')).toBe('01003462718')
  })

  // The sidebar link once read wa.me/20+201003462718: "20" put in front of a
  // number that already carried "+20"
  it('builds the WhatsApp link from the digits alone', () => {
    expect(whatsappHref('+201003462718')).toBe('https://wa.me/201003462718')
    expect(whatsappHref('+966501234567')).toBe('https://wa.me/966501234567')
    // A row from before E.164 still gets its country code, once
    expect(whatsappHref('01003462718')).toBe('https://wa.me/201003462718')
    expect(telHref('+201003462718')).toBe('tel:+201003462718')
    expect(telHref('01003462718')).toBe('tel:+201003462718')
  })
})

describe('a full name', () => {
  it.each([['كريم مصطفى'], ['هدى عبد العظيم'], ['Karim  Mostafa'], ["Jean-Paul O'Neil"], ['مُحمَّد علي']])('accepts %s', (name) => {
    expect(validateName(name)).toBe(name.replace(/\s+/g, ' '))
  })

  it.each([['one word', 'سامح'], ['one letter', 'م'], ['a one-letter word', 'محمد ع'], ['digits', 'كريم 123'], ['a number', '01012345678'], ['nothing', '']])(
    'refuses %s',
    (_name, value) => {
      expect(validateName(value)).toBeNull()
    }
  )
})

/** The visitor's messages in turn, each with what the model reported for it */
function converse(turns: [message: string, report: { name?: string; phone?: string } | null][]) {
  let state: ContactState = EMPTY_CONTACT
  const said: string[] = []
  const events = turns.map(([message, report]) => {
    said.push(message)
    const read = readContact(state, report, message, said)
    state = read.state
    return read.events
  })
  return { state, events }
}

describe('the name and number a conversation establishes', () => {
  it('stores a valid number from the message itself, whatever the model reported', () => {
    expect(converse([['موبايلي 0100 284 7901', null]])).toMatchObject({
      state: { phone: '+201002847901', phoneRejections: 0 },
      events: [{ phone: 'stored' }],
    })
  })

  // The demo widget, 12 October 2026: "010", then "9856546", then "879995233130"
  it('rejects a number that is not one, and stops asking after the second', () => {
    const { state, events } = converse([
      ['010', { phone: '010' }],
      ['9856546', { phone: '9856546' }],
      ['879995233130', { phone: '879995233130' }],
    ])
    expect(events.map((e) => e.phone)).toEqual(['rejected', 'rejected_final', 'rejected_final'])
    expect(state.phone).toBeNull()
  })

  it('rejects a bare number even when the model reports nothing', () => {
    expect(converse([['879995233130', null]]).events[0].phone).toBe('rejected')
  })

  it('leaves a sum, a date and a price alone', () => {
    const { state, events } = converse([
      ['1900-500+200', null],
      ['13-10-2026', null],
      ['عايز 10 عدسات، بكام الحالة كلها؟', null],
    ])
    expect(events.map((e) => e.phone)).toEqual(['none', 'none', 'none'])
    expect(state.phoneRejections).toBe(0)
  })

  it('keeps the number already stored when a later one is not valid', () => {
    const { state, events } = converse([
      ['01002847901', null],
      ['879995233130', null],
    ])
    expect(events[1].phone).toBe('rejected')
    expect(state.phone).toBe('+201002847901')
  })

  it('stores a full name', () => {
    expect(converse([['أنا كريم سامي', { name: 'كريم سامي' }]])).toMatchObject({
      state: { name: 'كريم سامي', nameIncomplete: false },
      events: [{ name: 'stored' }],
    })
  })

  it('asks once about a name that is not a full name, then accepts what was given and flags it', () => {
    const { state, events } = converse([
      ['اسمي م', { name: 'م' }],
      ['م', { name: 'م' }],
    ])
    expect(events.map((e) => e.name)).toEqual(['ask_again', 'stored_incomplete'])
    expect(state).toMatchObject({ name: 'م', nameIncomplete: true, pendingName: null })
  })

  it('accepts the name on the next message whatever that message is about', () => {
    const { state, events } = converse([
      ['أنا سامح', { name: 'سامح' }],
      ['والتأمين بيغطي؟', null],
    ])
    expect(events.map((e) => e.name)).toEqual(['ask_again', 'stored_incomplete'])
    expect(state).toMatchObject({ name: 'سامح', nameIncomplete: true })
  })

  it('takes the full name when the re-ask gets one, with no flag', () => {
    const { state, events } = converse([
      ['أنا سامح', { name: 'سامح' }],
      ['سامح عبد الله', { name: 'سامح عبد الله' }],
    ])
    expect(events.map((e) => e.name)).toEqual(['ask_again', 'stored'])
    expect(state).toMatchObject({ name: 'سامح عبد الله', nameIncomplete: false })
  })

  it('never asks a second time', () => {
    const { events } = converse([
      ['أنا سامح', { name: 'سامح' }],
      ['سامح', { name: 'سامح' }],
      ['سامح', { name: 'سامح' }],
      ['قلتلك سامح', { name: 'سامح' }],
    ])
    expect(events.filter((e) => e.name === 'ask_again')).toHaveLength(1)
  })

  it('drops a name the visitor never wrote: the model reports, it does not supply', () => {
    expect(converse([['عايز أحجز', { name: 'كريم مصطفى' }]])).toMatchObject({
      state: { name: null, pendingName: null },
      events: [{ name: 'none' }],
    })
  })

  it('finds the name the model copied with a tidied spelling', () => {
    expect(converse([['انا احمد علي', { name: 'أحمد علي' }]]).state.name).toBe('أحمد علي')
  })
})

describe('the reply states only what is on record', () => {
  const none = { status: 'none' } as const
  const quiet = { name: 'none', phone: 'none' } as const
  const compose = (over: Partial<Parameters<typeof composeReply>[0]>) =>
    composeReply({
      template: '',
      outcome: none,
      events: quiet,
      record: { name: null, phone: null },
      visitorMessages: [],
      language: 'ar',
      ...over,
    })

  // The demo widget, 12 October 2026: "تمام يا م، رقمك وصل" to 879995233130
  it('replaces the model\'s reply when the number was rejected, and says what is wrong', () => {
    const reply = compose({
      template: 'تمام يا م، رقمك وصل. تحب تحجز في فرع المعادي ولا التجمع؟',
      events: { name: 'none', phone: 'rejected' },
      visitorMessages: ['879995233130'],
    })
    // S4 since 19 December 2026: asks again, and no longer recites the format
    expect(reply).toBe(T.phoneInvalid)
    expect(reply).not.toMatch(/[a-z]/i)
  })

  it('stops asking after the second rejected number, and hands it to the team', () => {
    expect(compose({ template: 'تمام، رقمك وصل.', events: { name: 'none', phone: 'rejected_final' } })).toBe(T.phoneGiveUp)
  })

  it('asks for the full name instead of the model\'s reply, once a time is held', () => {
    const held: BookingOutcome = { status: 'needs_details', at: '2026-10-08T15:00:00.000Z', missing: ['name', 'phone'], handoff: false }
    const A = ar.botReplies.appointment
    expect(compose({ template: 'Got it, and your number?', outcome: held, events: { name: 'ask_again', phone: 'none' } })).toBe(
      A.needDetails.replace('{time}', formatAppointment('2026-10-08T15:00:00.000Z', 'ar')).replace('{missing}', A.listAnd.replace('{a}', A.missingName).replace('{b}', A.missingPhone))
    )
  })

  // The booking order: no name asked for before the appointment is complete.
  // The name given is kept, and taken as it is on the next message (readContact)
  it('does not ask about a short name before a time is held', () => {
    expect(compose({ template: 'Hello! Which day would suit you?', events: { name: 'ask_again', phone: 'none' } })).toBe(
      'Hello! Which day would suit you?'
    )
  })

  it('fills {{saved_phone}} from the record, in the form it is dialled', () => {
    expect(compose({ template: 'أيوه، رقمك عندنا {{saved_phone}}.', record: { name: 'كريم سامي', phone: '+201002847901' } })).toBe(
      'أيوه، رقمك عندنا 01002847901.'
    )
  })

  it('says nothing is on record when the placeholder has nothing to quote', () => {
    expect(compose({ template: 'أيوه، رقمك عندنا {{saved_phone}}. تحب أساعدك بحاجة تانية؟' })).toBe(
      `${T.noPhoneOnRecord} تحب أساعدك بحاجة تانية؟`
    )
    expect(compose({ template: 'اسمك عندنا {{saved_name}}.' })).toBe(T.noNameOnRecord)
  })

  // The demo widget, 12 October 2026: asked "سجلت رقم تليفوني؟" while phone was null
  it('removes a number read back from the chat that is not the one on record', () => {
    const reply = compose({
      template: 'أيوه، الرقم اللي بعتّه هو 879995233130. بس للتوضيح، الفريق هيأكدلك الميعاد.',
      visitorMessages: ['879995233130', 'سجلت رقم تليفوني ؟'],
    })
    expect(reply).not.toContain('879995233130')
    expect(reply).toBe(`بس للتوضيح، الفريق هيأكدلك الميعاد.\n${T.noPhoneOnRecord}`)
  })

  it('states the number on record in place of another one the visitor had sent', () => {
    const reply = compose({
      template: 'رقمك 879995233130 متسجل.',
      record: { name: null, phone: '+201097365130' },
      visitorMessages: ['879995233130', '01097365130'],
    })
    expect(reply).toBe(T.phoneOnRecord.replace('{phone}', '01097365130'))
  })

  it('leaves the number on record, and the business\'s own numbers, alone', () => {
    const template = 'رقمك 01097365130. للطوارئ اتصل على 01002847562 أو 02-25201184.'
    expect(compose({ template, record: { name: null, phone: '+201097365130' }, visitorMessages: ['01097365130'] })).toBe(template)
  })
})

describe('a name code has accepted is not asked for again', () => {
  const none = { status: 'none' } as const
  const known = { name: 'م', phone: '+201002847901', phoneGivenUp: false, time: false }
  const compose = (over: Partial<Parameters<typeof composeReply>[0]>) =>
    composeReply({
      template: 'محتاج اسمك بالكامل لو سمحت.',
      outcome: none,
      events: { name: 'stored_incomplete', phone: 'none' },
      record: { name: 'م', phone: '+201002847901' },
      visitorMessages: [],
      language: 'ar',
      known,
      ...over,
    })
  const hello = (name: string) => T.nameAck.replace('{name}', name)
  const A = ar.botReplies.appointment

  // The eval, case NM01, 13 October 2026
  it('greets the visitor by the name they gave and asks for the next thing the booking needs', () => {
    expect(compose({})).toBe(`${hello('م')}\n${A.askTime}`)
    // The appointment before the number (the booking order); the number once a time is held
    expect(compose({ known: { ...known, phone: null } })).toBe(`${hello('م')}\n${A.askTime}`)
    expect(compose({ known: { ...known, phone: null, time: true } })).toBe(`${hello('م')}\n${T.phoneAsk}`)
    // The number is not asked for once the bot has stopped asking for it
    expect(compose({ known: { ...known, phone: null, phoneGivenUp: true } })).toBe(`${hello('م')}\n${A.askTime}`)
  })

  it('never says the name was not a full one', () => {
    const reply = compose({ template: 'اسمك مكتوب من جزء واحد، ممكن تكمله؟ الاسم لازم يكون اسمين.' })
    expect(reply).toBe(`${hello('م')}\n${A.askTime}`)
  })

  it('keeps on asking on later messages too, when the model does', () => {
    expect(compose({ events: { name: 'none', phone: 'none' } })).toBe(`${hello('م')}\n${A.askTime}`)
  })

  it('uses the first name, and adds nothing when nothing is missing', () => {
    expect(compose({ template: 'محتاج الاسم الرباعي كامل لو سمحت.', known: { ...known, name: 'محمود رضا', time: true } })).toBe(hello('محمود'))
  })

  it('keeps what else the model said, and the question it asked about something else', () => {
    expect(compose({ template: 'محتاج اسمك بالكامل لو سمحت. تحب أنهي فرع؟' })).toBe(`${hello('م')}\nتحب أنهي فرع؟`)
    expect(compose({ template: 'محتاج اسمك بالكامل. التبييض بالليزر بـ4500 جنيه.' })).toBe(
      `${hello('م')}\nالتبييض بالليزر بـ4500 جنيه.\n${A.askTime}`
    )
  })

  it('lets what code says of the booking be the way forward', () => {
    const at = '2026-10-06T16:00:00.000Z'
    const reply = compose({ template: 'محتاج اسمك بالكامل لو سمحت.', outcome: { status: 'booked', at, confirmed: true, changed: true } })
    // The appointment's sentence opens with "تمام" itself
    expect(reply).toBe(A.bookedConfirmed.replace('{time}', 'الثلاثاء 6 أكتوبر الساعة 7:00 مساءً'))
  })

  it('leaves alone a reply that is not about the visitor\'s name', () => {
    for (const template of ['اسم الدكتورة منة، ومتخصصة في الأطفال.', 'اسمحلي أسألك: تحب أنهي فرع؟', 'تمام يا م. تحب الميعاد إمتى؟', 'اسمك عندنا {{saved_name}}.']) {
      expect(compose({ template })).toBe(template.replace('{{saved_name}}', 'م'))
    }
  })

  it('leaves the model\'s question alone while the name is not on record', () => {
    const template = 'ممكن أعرف اسمك؟'
    expect(compose({ template, events: { name: 'none', phone: 'none' }, known: { ...known, name: null } })).toBe(template)
    // The widget's test chat passes nothing: nothing is checked
    expect(compose({ template, known: undefined })).toBe(template)
  })
})

describe('what the model is told about the record', () => {
  it('names what is on record, so it is not asked for again', () => {
    const told = describeContact({ ...EMPTY_CONTACT, name: 'كريم سامي', phone: '+201002847901' })
    expect(told).toContain(NAME_ON_RECORD_AR)
    expect(told).toContain(PHONE_ON_RECORD_AR)
    // The values themselves stay out of the prompt: the reply quotes them through placeholders
    expect(told).not.toContain('01002847901')
    expect(told).not.toContain('كريم')
  })

  it('tells the model to stop asking for the phone once the system has', () => {
    expect(describeContact({ ...EMPTY_CONTACT, phoneRejections: 2 })).toContain(PHONE_GIVEN_UP_AR)
    expect(describeContact({ ...EMPTY_CONTACT, phoneRejections: 1 })).toContain(DAY_ONLY_PHONE_NOT_YET_AR)
  })

  it('tells the model the name was asked about once', () => {
    expect(describeContact({ ...EMPTY_CONTACT, pendingName: 'سامح' })).toContain(PARTIAL_NAME_AR)
  })

  // 26 October 2026: the on-record lines were English in a block that was otherwise Arabic, for every returning visitor.
  // THE SCOPE IS describeContact AND STOPS THERE. The booking blocks keep their JSON keys in Latin on purpose
  // ("appointment", "other_answer", "day_type", "needs_team_check", {{appointment}}): widened to the prompt as a
  // whole, this would fire on correct content, and the fix someone reaches for is to Arabise a JSON key.
  it('describeContact reads in one language in every mode and every state: not a Latin letter in it', () => {
    const states: Partial<ContactState>[] = [
      {},
      { name: 'كريم سامي' },
      { phone: '+201002847901' },
      { name: 'كريم سامي', phone: '+201002847901' },
      { pendingName: 'سامح' },
      { phoneRejections: 2 },
    ]
    for (const mode of ['appointment', 'day_only', 'none'] as const) {
      for (const state of states) expect(describeContact({ ...EMPTY_CONTACT, ...state }, mode)).not.toMatch(/[A-Za-z]/)
    }
  })
})
