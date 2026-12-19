import { z } from 'zod'
import type { ChannelType } from './channels'
import type { ConversationStage, DateRange } from './conversations'

export const LEAD_STATUSES = [
  'new',
  'contacted',
  'appointment_booked',
  'showed_up',
  'no_show',
  'lost',
] as const
export type LeadStatus = (typeof LEAD_STATUSES)[number]

/** Statuses that still need work — used for the "active leads" stat */
export const ACTIVE_LEAD_STATUSES: LeadStatus[] = ['new', 'contacted', 'appointment_booked']

/**
 * Final statuses: the episode is over. A conversation has at most one lead
 * outside these (index one_open_lead_per_conversation); a returning customer
 * gets a new lead.
 */
export const CLOSED_LEAD_STATUSES: LeadStatus[] = ['showed_up', 'no_show', 'lost']

/** Another lead of the same conversation (an earlier or later visit) */
export type LeadVisit = {
  id: string
  status: LeadStatus
  service_requested: string | null
  appointment_at: string | null
  appointment_confirmed: boolean
  ai_appointment: Pick<AiAppointment, 'at' | 'day_only' | 'validated'> | null
  created_at: string
}

export type LeadFilters = {
  clientId?: string
  status?: LeadStatus
  channelType?: ChannelType
  range?: DateRange
  q?: string
}

export type LeadListItem = {
  id: string
  name: string | null
  phone: string | null
  service_requested: string | null
  status: LeadStatus
  created_at: string
  last_contacted_at: string | null
  follow_up_date: string | null
  confidence_score: number | null
  /** Read for the status badge: an unchecked day-only visit is a request (isUncheckedDayRequest) */
  appointment_at: string | null
  appointment_confirmed: boolean
  ai_appointment: Pick<AiAppointment, 'at' | 'day_only' | 'validated'> | null
  client: { id: string; name: string }
  /** `stage`: where the customer stands (conversation_stage), read for the lead panel only; null for a closed conversation */
  conversation: { id: string; channel: { type: ChannelType; name: string } | null; stage?: ConversationStage | null } | null
}

/** What the status badge reads besides the status (LeadStatusBadge) */
export type LeadStatusVisit = Pick<LeadListItem, 'appointment_at' | 'appointment_confirmed' | 'ai_appointment'>

export type LeadExtractedData = {
  is_lead?: boolean
  confidence?: number
  name?: string | null
  phone?: string | null
  /**
   * The name was accepted after one re-ask without being a full name (two
   * words, letters only). Information for the team, not a defect in the lead.
   */
  name_incomplete?: boolean
  /**
   * The name and number as code accepted them (readContact), next to what
   * the analysis itself read above. These are what the assistant last put on
   * the lead: a field that still equals them is the assistant's own to
   * replace; anything else was edited by the team and stays.
   */
  accepted_name?: string | null
  accepted_phone?: string | null
  /**
   * Other valid numbers the visitor wrote in the message that gave the phone (E.164). The first is the
   * lead's phone; these are kept here and shown nowhere yet (leads.notes is the team's own field).
   */
  other_phones?: string[]
  service_requested?: string | null
  budget?: string | null
  branch?: string | null
  preferred_time?: string | null
  summary?: string | null
}

/** What the assistant last set as the appointment (leads.ai_appointment) */
export type AiAppointment = {
  at: string
  /** The hour was chosen from a part of the day ("Thursday morning") */
  approximate: boolean
  /** The assistant confirmed it itself (auto-confirm was on) */
  confirmed: boolean
  /**
   * 'reply': booked while answering, and the visitor was told this time.
   * 'analysis': read from a message the bot didn't answer (an agent had taken
   * over, the message limit was reached, or the reply failed) — nobody told
   * the visitor anything. Absent on older rows.
   */
  source?: 'reply' | 'analysis'
  /**
   * A time the visitor asked for that is NOT an appointment: their name or
   * phone number was still missing, so appointment_at was left alone. It
   * becomes the appointment once both are on record (confirmPending).
   */
  pending?: true
  /**
   * The model reported that it believed the time might not be honoured (a
   * holiday, a doctor away, or it could not tell). For the team only: it
   * never decides whether the visitor is told the appointment is confirmed.
   */
  needs_team_check?: true
  /**
   * A day-only visit (first come, first served): the DAY is the booking.
   * `at` is that day's opening time (midday without hours), only to place it
   * on the day: never shown or stated as an appointment time.
   */
  day_only?: true
  /**
   * Code checked the day (and time) against the business's opening hours.
   * Absent on rows from before 22 October 2026: read as not checked, so the
   * visitor is told of a request, never of a booking.
   */
  validated?: boolean
}

export type LeadDetail = LeadListItem & {
  appointment_at: string | null
  ai_appointment: AiAppointment | null
  appointment_confirmed: boolean
  showed_up: boolean | null
  arrival_confirmed_at: string | null
  no_show_reason: string | null
  budget: string | null
  branch: string | null
  notes: string | null
  updated_at: string
  ai_extracted_data: LeadExtractedData | null
  /** 1 for the conversation's first lead, 2 for the customer's next one… */
  visit_number: number
  /** The conversation's other leads, oldest first */
  visits: LeadVisit[]
}

export type LeadEventType =
  | 'appointment_set'
  | 'appointment_confirmed'
  | 'created'
  | 'status_changed'
  | 'details_updated'
  | 'notes_updated'
  | 'follow_up_set'
  | 'contacted'

export type LeadEvent = {
  id: string
  event_type: LeadEventType
  from_value: string | null
  to_value: string | null
  actor_id: string | null
  created_at: string
}

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max, 'tooLong')
    .transform((v) => (v === '' ? null : v))
    .nullable()

/** Fields a user may edit on a lead (all optional: partial updates). */
export const leadUpdateSchema = z
  .object({
    name: optionalText(120),
    phone: z
      .string()
      .trim()
      .max(30)
      .nullable()
      .transform((v) => (v ? v : null)),
    service_requested: optionalText(300),
    budget: optionalText(120),
    branch: optionalText(120),
    notes: optionalText(5000),
    status: z.enum(LEAD_STATUSES),
    follow_up_date: z.iso.datetime({ offset: true }).nullable(),
    last_contacted_at: z.iso.datetime({ offset: true }).nullable(),
  })
  .partial()

export type LeadUpdateInput = z.input<typeof leadUpdateSchema>

export type LeadActionResult =
  | { ok: true }
  | { ok: false; error: 'unauthorized' | 'forbidden' | 'notFound' | 'validation' | 'invalidPhone' | 'impersonating' | 'unknown' }
