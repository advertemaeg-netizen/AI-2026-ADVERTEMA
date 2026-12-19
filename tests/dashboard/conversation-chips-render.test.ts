import { createElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider, createTranslator } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import en from '../../messages/en.json'
import { CONVERSATION_ALERTS, CONVERSATION_STAGES, type ConversationAlert, type ConversationDetail, type ConversationStage, type ConversationStatusCounts } from '@/lib/types/conversations'
import type { LeadDetail } from '@/lib/types/leads'

/**
 * THE CHIPS ARE RENDERED HERE, ON THE SERVER, AS PRODUCTION RENDERS THEM.
 *
 * On 19 December 2026 the inbox went down for every account: the filter row
 * wrapped a link in <Badge asChild>, Badge gave its slot two children, and
 * Radix's Slot threw "Slot failed to slot onto its children" on every load.
 * Types, lint and 1270 tests passed, because nothing rendered the page. This
 * file renders the list row, the conversation header, the lead panel and the
 * filter row with every stage and every alert: an error thrown while
 * rendering fails here, not in production.
 *
 * Only what needs a running Next.js is replaced: the locale-aware Link (an
 * <a>, one element, as the real one is), the router, the browser's Supabase
 * client (used in effects only, which a server render never runs) and the
 * server-side translator (the same messages, through next-intl's own).
 */

vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...props }: { href: unknown; children?: ReactNode } & Record<string, unknown>) =>
    createElement('a', { ...props, href: typeof href === 'string' ? href : JSON.stringify(href) }, children),
  useRouter: () => ({ push() {}, replace() {}, refresh() {}, back() {} }),
  usePathname: () => '/dashboard/conversations',
  redirect: () => {},
}))
vi.mock('next-intl/server', () => ({
  getTranslations: async (namespace: string) => createTranslator({ locale: 'en', messages: en, namespace: namespace as never }),
}))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }))

// The provider's props type asks for `children`; createElement takes them as its third argument, which the type does not see
const Provider = NextIntlClientProvider as unknown as (props: { locale: string; messages: typeof en; timeZone: string; now: Date; children?: ReactNode }) => ReactElement
const render = (element: ReactElement) =>
  renderToStaticMarkup(createElement(Provider, { locale: 'en', messages: en, timeZone: 'Africa/Cairo', now: new Date('2026-12-19T12:00:00Z') }, element))

const T = en.conversations
const NOW = '2026-12-19T09:00:00.000Z'

function conversation(stage: ConversationStage | null, alert: ConversationAlert | null): ConversationDetail {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    status: stage === null ? 'closed' : 'new',
    contact_name: 'Test Person',
    contact_identifier: 'test-contact',
    last_message_at: NOW,
    last_message_preview: 'test message',
    last_message_role: 'user',
    assigned_to: null,
    needs_human_since: alert === 'needs_team' ? NOW : null,
    needs_human_reason: alert === 'needs_team' ? 'no_answer' : null,
    stage,
    alert,
    created_at: NOW,
    auto_reply_enabled: true,
    thread: 'dm',
    client: { id: '00000000-0000-4000-8000-000000000002', name: 'Test Client', industry: null, status: 'active' },
    channel: { id: '00000000-0000-4000-8000-000000000003', type: 'website', name: 'Website' },
  }
}

const alertLabel = (alert: ConversationAlert) => (alert === 'needs_team' ? T.needsHuman.badge.no_answer : T.alert[alert])
/** Every stage with no alert, every alert on an enquiry, and a closed conversation */
const CASES: [ConversationStage | null, ConversationAlert | null][] = [
  ...CONVERSATION_STAGES.map((stage): [ConversationStage, null] => [stage, null]),
  ...CONVERSATION_ALERTS.map((alert): [ConversationStage, ConversationAlert] => ['enquiry', alert]),
  [null, null],
]

describe('the inbox row', () => {
  it.each(CASES)('renders stage %s with alert %s', async (stage, alert) => {
    const { ConversationRow } = await import('../../app/[locale]/dashboard/conversations/_components/conversation-row')
    const html = render(createElement(ConversationRow, { conversation: conversation(stage, alert) }))
    if (stage) expect(html).toContain(T.stage[stage])
    else expect(html).toContain(T.status.closed)
    if (alert) expect(html).toContain(alertLabel(alert))
  })
})

describe('the conversation header', () => {
  it.each(CASES)('renders stage %s with alert %s, and the clear button on the upset chip only', async (stage, alert) => {
    const { ConversationView } = await import('../../app/[locale]/dashboard/conversations/[id]/_components/conversation-view')
    const html = render(
      createElement(ConversationView, {
        initialConversation: conversation(stage, alert),
        initialMessages: [],
        reply: { blocked: null, windowEndsAt: null },
        origin: null,
        team: [],
        leads: [],
        canManage: true,
        currentUserId: '00000000-0000-4000-8000-000000000009',
      } as never)
    )
    if (stage) expect(html).toContain(T.stage[stage])
    if (alert) expect(html).toContain(alertLabel(alert))
    expect(html.includes(`>${T.alert.clearUpset}<`)).toBe(alert === 'upset')
  })
})

describe('the lead panel', () => {
  it.each([...CONVERSATION_STAGES, null])('renders the stage chip for %s', async (stage) => {
    const { LeadView } = await import('../../app/[locale]/dashboard/leads/[id]/_components/lead-view')
    const lead = {
      id: '00000000-0000-4000-8000-000000000004',
      name: 'Test Person',
      phone: '+201012345678',
      service_requested: null,
      status: 'new',
      confidence_score: null,
      created_at: NOW,
      updated_at: NOW,
      assigned_to: null,
      follow_up_date: null,
      appointment_at: null,
      ai_appointment: null,
      appointment_confirmed: false,
      showed_up: null,
      arrival_confirmed_at: null,
      no_show_reason: null,
      budget: null,
      branch: null,
      notes: null,
      ai_extracted_data: null,
      visit_number: 1,
      visits: [],
      client: { id: '00000000-0000-4000-8000-000000000002', name: 'Test Client' },
      conversation: { id: '00000000-0000-4000-8000-000000000001', stage, channel: { type: 'website', name: 'Website' } },
    } as unknown as LeadDetail
    const html = render(createElement(LeadView, { lead, events: [], team: [], canManage: true, currentUserId: '00000000-0000-4000-8000-000000000009' }))
    for (const each of CONVERSATION_STAGES) expect(html.includes(`>${T.stage[each]}<`) || html.includes(`${T.stage[each]}</span>`)).toBe(each === stage)
  })
})

describe('the filter row above the inbox', () => {
  const counts: ConversationStatusCounts = {
    all: 12,
    alert: { needs_team: 1, upset: 2, waiting: 3, no_reply: 4 },
    stage: { enquiry: 5, numbers_sent: 6, details_captured: 7, booked: 8 },
  }
  const VIEWS = [undefined, ...CONVERSATION_ALERTS.map((key) => ({ kind: 'alert' as const, key })), ...CONVERSATION_STAGES.map((key) => ({ kind: 'stage' as const, key }))]

  it.each(VIEWS)('renders every chip as one link, with %o selected', async (view) => {
    const { StatusFilter } = await import('../../app/[locale]/dashboard/conversations/_components/status-filter')
    // A server component: awaited as Next awaits it, then rendered
    const html = render(await StatusFilter({ view, counts, params: { q: 'x', view: 'stage.booked' } }))
    expect(html.match(/<a /g)).toHaveLength(9)
    expect(html.match(/aria-current="true"/g)).toHaveLength(1)
    for (const key of CONVERSATION_ALERTS) expect(html).toContain(T.alert[key])
    for (const key of CONVERSATION_STAGES) expect(html).toContain(T.stage[key])
    expect(html).toContain(T.filter.all)
  })

  it('renders without counts when they could not be read', async () => {
    const { StatusFilter } = await import('../../app/[locale]/dashboard/conversations/_components/status-filter')
    expect(render(await StatusFilter({ view: undefined, counts: null, params: {} })).match(/<a /g)).toHaveLength(9)
  })
})

describe('an image in the conversation', () => {
  const message = (extra: Record<string, unknown>) => ({
    id: crypto.randomUUID(),
    conversation_id: '00000000-0000-4000-8000-000000000001',
    role: 'user',
    content: '[image]',
    sender_id: null,
    created_at: NOW,
    ...extra,
  })
  const view = async (messages: Record<string, unknown>[]) => {
    const { ConversationView } = await import('../../app/[locale]/dashboard/conversations/[id]/_components/conversation-view')
    return render(
      createElement(ConversationView, {
        initialConversation: conversation('enquiry', null),
        initialMessages: messages,
        reply: { blocked: null, windowEndsAt: null },
        origin: null,
        team: [],
        leads: [],
        canManage: true,
        currentUserId: '00000000-0000-4000-8000-000000000009',
      } as never)
    )
  }

  it.each(['whatsapp_type', 'messenger_type', 'instagram_type'])('shows the label and the summary under an image that was described (%s)', async (key) => {
    const html = await view([message({ [key]: 'image', image_summary: 'A TEST SUMMARY' })])
    expect(html).toContain(T.imageSummaryLabel)
    expect(html).toContain('A TEST SUMMARY')
    expect(html).not.toContain(T.imageNotDescribed)
  })

  it('shows "not described" under an image with no summary, and nothing under a message that is not an image', async () => {
    const plain = await view([message({ messenger_type: 'image', image_summary: null })])
    expect(plain).toContain(T.imageNotDescribed)
    expect(plain).not.toContain(T.imageSummaryLabel)

    const others = await view([message({}), message({ whatsapp_type: 'audio' }), message({ role: 'assistant', messenger_type: 'image' })])
    expect(others).not.toContain(T.imageNotDescribed)
    expect(others).not.toContain(T.imageSummaryLabel)
  })
})

describe('a follow-up in the conversation', () => {
  it('is labelled automatic, and an ordinary reply is not', async () => {
    const { ConversationView } = await import('../../app/[locale]/dashboard/conversations/[id]/_components/conversation-view')
    const view = (messages: Record<string, unknown>[]) =>
      render(
        createElement(ConversationView, {
          initialConversation: conversation('enquiry', null),
          initialMessages: messages,
          reply: { blocked: null, windowEndsAt: null },
          origin: null,
          team: [],
          leads: [],
          canManage: true,
          currentUserId: '00000000-0000-4000-8000-000000000009',
        } as never)
      )
    const row = (extra: Record<string, unknown>) => ({ id: crypto.randomUUID(), conversation_id: '00000000-0000-4000-8000-000000000001', role: 'assistant', content: 'a message', sender_id: null, created_at: NOW, ...extra })

    for (const number of [1, 2]) expect(view([row({ follow_up: number })])).toContain(T.followUpLabel)
    expect(view([row({ follow_up: null }), row({}), row({ role: 'user', follow_up: 1 })])).not.toContain(T.followUpLabel)
  })
})
