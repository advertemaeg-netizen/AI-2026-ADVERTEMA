import { createElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import ar from '../../messages/ar.json'
import en from '../../messages/en.json'
import { FOLLOW_UP_DELAYS, FOLLOW_UP_DELAY_KEY, type BotSettingsInput, type FollowUpDelay } from '@/lib/types/bot-settings'

/**
 * THE BOT SETTINGS FORM IS RENDERED HERE, ON THE SERVER, AS PRODUCTION RENDERS
 * IT, with the three follow-up settings in each state beside the voice and
 * image switches. A component that throws while rendering took the inbox down
 * on 19 December 2026 with every other test green
 * (tests/dashboard/conversation-chips-render.test.ts says how); this is the
 * same guard for the form the follow-up settings were added to.
 *
 * Only what needs a running Next.js is replaced: the locale-aware Link and
 * router, and the browser's Supabase client (used in effects only).
 */

vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...props }: { href: unknown; children?: ReactNode } & Record<string, unknown>) =>
    createElement('a', { ...props, href: typeof href === 'string' ? href : JSON.stringify(href) }, children),
  useRouter: () => ({ push() {}, replace() {}, refresh() {}, back() {} }),
  usePathname: () => '/dashboard/clients/x/bot-settings',
  redirect: () => {},
}))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }))

// The provider's props type asks for `children`; createElement takes them as its third argument, which the type does not see
const Provider = NextIntlClientProvider as unknown as (props: { locale: string; messages: typeof en; timeZone: string; now: Date; children?: ReactNode }) => ReactElement

const T = en.botSettings

const settings = (over: Partial<BotSettingsInput> = {}): BotSettingsInput => ({
  system_prompt: 'You are the assistant of a test business.',
  tone: 'friendly',
  language: 'ar',
  temperature: 0.7,
  max_response_length: 500,
  welcome_message: 'Welcome',
  fallback_message: 'Fallback',
  service_unavailable_message: 'Unavailable',
  auto_confirm_appointments: true,
  business_hours: null,
  booking_mode: null,
  name_strictness: 'single',
  understand_voice: false,
  understand_images: false,
  follow_up_enabled: false,
  follow_up_first_delay_minutes: 60,
  follow_up_second: false,
  ...over,
})

async function render(initialSettings: BotSettingsInput, canManage = true) {
  const { BotSettingsForm } = await import('../../app/[locale]/dashboard/clients/[clientId]/bot-settings/_components/bot-settings-form')
  return renderToStaticMarkup(
    createElement(
      Provider,
      { locale: 'en', messages: en, timeZone: 'Africa/Cairo', now: new Date('2026-12-20T12:00:00Z') },
      createElement(BotSettingsForm, { clientId: '00000000-0000-4000-8000-000000000002', clientName: 'Test Client', initialSettings, canManage })
    )
  )
}

/** A switch as it was rendered: whether it is on, by its id */
const switched = (html: string, id: string) => {
  const tag = html.match(new RegExp(`<button[^>]*\\bid="${id}"[^>]*>`))?.[0]
  if (!tag) throw new Error(`no switch with the id ${id} was rendered`)
  expect(tag).toContain('role="switch"')
  return /aria-checked="true"/.test(tag)
}
/** Whether a rendered tag carries the disabled ATTRIBUTE: its class names say "disabled:" too, so those are set aside first */
const isDisabled = (tag: string) => /\sdisabled(=""|\s|>)/.test(tag.replace(/\sclass="[^"]*"/, ''))
const SWITCHES = ['understand_voice', 'understand_images', 'follow_up_enabled', 'follow_up_second'] as const
const state = (html: string) => Object.fromEntries(SWITCHES.map((id) => [id, switched(html, id)]))

/**
 * The delay's select, as rendered. WHAT A SERVER RENDER CANNOT SHOW: which
 * option is chosen. The select (Radix) prints its chosen label only once it
 * has mounted in a browser; on the server its value is an empty span, for
 * this select and every other in the form. So this checks that the select is
 * there and rendered for each delay without throwing, and the labels are
 * checked against the message files below. The chosen value on screen needs
 * a browser.
 */
const delaySelect = (html: string) => {
  const trigger = html.match(/<button[^>]*\bid="follow_up_first_delay_minutes"[^>]*>/)?.[0]
  if (!trigger) throw new Error('the first-delay select was not rendered')
  return trigger
}

describe('the bot settings form', () => {
  it('renders the three follow-up settings with their labels and hints, beside the voice and image switches', async () => {
    const html = await render(settings())
    for (const text of [T.fields.understandVoice, T.fields.understandImages, T.fields.followUpEnabled, T.fields.followUpFirstDelay, T.fields.followUpSecond, T.hints.followUpSecond]) expect(html).toContain(text)
    // The hint is long and carries an apostrophe the renderer escapes: its opening words are enough to know it is there
    expect(html).toContain(T.hints.followUpEnabled.slice(0, 40))
    // In the order of the form: voice, images, then the three follow-up settings
    const order = ['understand_voice', 'understand_images', 'follow_up_enabled', 'follow_up_first_delay_minutes', 'follow_up_second'].map((id) => html.indexOf(`id="${id}"`))
    expect(order.every((at) => at > -1)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })

  it('everything off: the state every client starts in', async () => {
    const html = await render(settings())
    for (const id of [...SWITCHES, 'follow_up_first_delay_minutes']) expect(isDisabled(html.match(new RegExp(`<button[^>]*\\bid="${id}"[^>]*>`))?.[0] ?? '')).toBe(false)
    expect(state(html)).toEqual({ understand_voice: false, understand_images: false, follow_up_enabled: false, follow_up_second: false })
  })

  it.each(FOLLOW_UP_DELAYS)('follow-up on, first delay %i minutes', async (minutes) => {
    const html = await render(settings({ follow_up_enabled: true, follow_up_first_delay_minutes: minutes as FollowUpDelay }))
    expect(state(html)).toEqual({ understand_voice: false, understand_images: false, follow_up_enabled: true, follow_up_second: false })
    expect(delaySelect(html)).toContain('role="combobox"')
    expect(isDisabled(delaySelect(html))).toBe(false)
  })

  it('the second follow-up on', async () => {
    expect(state(await render(settings({ follow_up_enabled: true, follow_up_second: true })))).toEqual({ understand_voice: false, understand_images: false, follow_up_enabled: true, follow_up_second: true })
  })

  it('all five together: voice, images, follow-up, a three-hour delay, the second follow-up', async () => {
    const html = await render(settings({ understand_voice: true, understand_images: true, follow_up_enabled: true, follow_up_first_delay_minutes: 180, follow_up_second: true }))
    expect(state(html)).toEqual({ understand_voice: true, understand_images: true, follow_up_enabled: true, follow_up_second: true })
    expect(delaySelect(html)).toContain('role="combobox"')
  })

  it('every delay the form offers has its label, in both languages', () => {
    for (const minutes of FOLLOW_UP_DELAYS) {
      const key = FOLLOW_UP_DELAY_KEY[minutes]
      expect(en.botSettings.followUpDelays[key]).toBeTruthy()
      expect(ar.botSettings.followUpDelays[key]).toBeTruthy()
    }
    expect(Object.keys(en.botSettings.followUpDelays).sort()).toEqual(Object.values(FOLLOW_UP_DELAY_KEY).sort())
    expect(Object.keys(ar.botSettings.followUpDelays).sort()).toEqual(Object.values(FOLLOW_UP_DELAY_KEY).sort())
  })

  it('renders in Arabic too, with the three follow-up labels', async () => {
    const { BotSettingsForm } = await import('../../app/[locale]/dashboard/clients/[clientId]/bot-settings/_components/bot-settings-form')
    const html = renderToStaticMarkup(
      createElement(
        Provider,
        { locale: 'ar', messages: ar as unknown as typeof en, timeZone: 'Africa/Cairo', now: new Date('2026-12-20T12:00:00Z') },
        createElement(BotSettingsForm, { clientId: '00000000-0000-4000-8000-000000000002', clientName: 'Test Client', initialSettings: settings({ follow_up_enabled: true, follow_up_second: true }), canManage: true })
      )
    )
    for (const text of [ar.botSettings.fields.followUpEnabled, ar.botSettings.fields.followUpFirstDelay, ar.botSettings.fields.followUpSecond, ar.botSettings.hints.followUpSecond]) expect(html).toContain(text)
    expect(state(html)).toEqual({ understand_voice: false, understand_images: false, follow_up_enabled: true, follow_up_second: true })
  })

  it('renders for someone who may not change it: every one of the five is disabled', async () => {
    const html = await render(settings({ follow_up_enabled: true, follow_up_second: true }), false)
    for (const id of [...SWITCHES, 'follow_up_first_delay_minutes']) {
      const tag = html.match(new RegExp(`<button[^>]*\\bid="${id}"[^>]*>`))?.[0] ?? ''
      expect(isDisabled(tag)).toBe(true)
    }
  })
})
