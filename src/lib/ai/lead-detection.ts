import 'server-only'
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import { generateJson, type ChatTurn, type JsonSchema } from '@/lib/ai/provider'
import type { AiUsageContext } from '@/lib/ai/usage'
import {
  APPOINTMENT_COMPONENTS,
  APPOINTMENT_REQUEST_SCHEMA,
  appointmentRequestSchema,
  type HoursInput,
} from '@/lib/ai/appointment'
import { leadsOf, recordAppointment } from '@/lib/ai/booking'
import { validateName, type ContactState } from '@/lib/ai/contact'
import { normalizePhone } from '@/lib/phone'
import { claimLeadAnalysis } from '@/lib/subscription-limits'
import { CLOSED_LEAD_STATUSES, type LeadExtractedData, type LeadStatus } from '@/lib/types/leads'
import { errorForLog } from '@/lib/log'

/** Minimum confidence to *create* a lead (an open lead is always enriched) */
export const LEAD_CONFIDENCE_THRESHOLD = 0.7

const SYSTEM_PROMPT = `You analyze chat conversations between a website visitor and a business's AI assistant, to find sales leads.

Decide whether the VISITOR shows clear buying intent (wants to order, book, buy, get a quote, or be contacted about a service) and how confident you are, from 0 to 1. Greetings, general questions and small talk alone are not buying intent.

Extract details ONLY from what the visitor wrote. Never take a name, phone number or other detail that only appears in the assistant's messages — those often contain the business's own phone number or address. (If the assistant repeats something the visitor wrote, that's fine: the visitor still wrote it.)

The LATEST statement always wins. Visitors change their minds mid-conversation: "8 PM" then "make it 11:30", one name then a correction, one number then another. For every field, read the whole conversation in order and return the most recent value the visitor gave; a later change cancels everything before it on that field. Never return an earlier value that the visitor has since changed.

- name: the visitor's name
- phone: the visitor's phone number, with every digit, exactly as written. Numbers are often glued to words ("رقم التليفون01098273812") or written in Arabic digits (٠١٠…); copy all the digits. Never shorten, mask or replace digits with X.
- service_requested: what they want (product, service, order items)
- budget: any budget or price range they mention
- branch: a branch or location they mention
- preferred_time: a date/time they want (appointment, delivery), in their own words
- summary: one short sentence in Arabic describing the request
Use null for anything not stated.

customer_upset: true only when the customer's latest messages show clear anger, a complaint about the service, or a threat to leave or to report. Not for a neutral question, a price objection, or short replies. Judge tone only. Never infer or record anything about health. "Latest" is what the visitor wrote since the assistant last spoke: an earlier message that was already answered does not count again.

Lines marked "Visitor (voice transcript)" are an automatic transcription of a voice note and may contain wrong words. Take buying intent from them freely. Take a name, a phone number, a date or a day from one ONLY when a later assistant message read that same value back and a later visitor message confirmed it, or the visitor later wrote it themselves; otherwise treat that detail as not given. A value the visitor confirmed counts as written by the visitor.
`

// Only for messages the bot didn't answer: when it does, the reply call reads
// the appointment (the reply has to quote what was stored). Same components,
// same resolver either way. Unlike the reply call, the analysis reads the
// whole conversation and has no draft to hold earlier parts: it reports the
// whole request.
const APPOINTMENT_PROMPT = `

Appointments ("appointment", null when the visitor asked for none):
${APPOINTMENT_COMPONENTS}
- When the latest message only completes what they asked before (answering which part of the day, or which hour), report the whole request: the day and hour from earlier with what they just added.
- With no specific day ("next week", "soon") or no time at all, "appointment" is null.`

// Structured-output schema (JSON Schema; each provider translates it). The
// model writes the properties in this order.
const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    is_lead: { type: 'boolean' },
    confidence: { type: 'number' },
    name: { type: ['string', 'null'] },
    phone: { type: ['string', 'null'] },
    service_requested: { type: ['string', 'null'] },
    budget: { type: ['string', 'null'] },
    branch: { type: ['string', 'null'] },
    preferred_time: { type: ['string', 'null'] },
    summary: { type: ['string', 'null'] },
    // The conversation's upset alert (raiseUpset): tone only, and never part of the lead
    customer_upset: { type: 'boolean' },
  },
  required: ['is_lead', 'confidence'],
} satisfies JsonSchema

const nullableText = z
  .string()
  .nullish()
  .transform((v) => (v && v.trim() ? v.trim().slice(0, 300) : null))

const analysisSchema = z.object({
  is_lead: z.boolean(),
  confidence: z.number().transform((v) => Math.min(Math.max(v, 0), 1)),
  name: nullableText,
  phone: nullableText,
  service_requested: nullableText,
  budget: nullableText,
  branch: nullableText,
  preferred_time: nullableText,
  summary: nullableText,
  // Absent or malformed reads as not upset: an alert is raised only on a clear true
  customer_upset: z.boolean().nullish().catch(null).transform((v) => v === true),
  appointment: appointmentRequestSchema.nullish().catch(null),
})

export type LeadAnalysis = z.infer<typeof analysisSchema>

/**
 * `usage`: whose analysis this is, to log its cost. `withAppointment`: also
 * read the appointment the visitor asked for (messages the bot didn't answer).
 */
export async function analyzeConversation(
  history: ChatTurn[],
  usage?: AiUsageContext,
  withAppointment = false
): Promise<LeadAnalysis> {
  const transcript = history
    .map((turn) => `${turn.role === 'user' ? (turn.voice ? 'Visitor (voice transcript)' : 'Visitor') : 'Assistant'}: ${turn.content}`)
    .join('\n')
  const raw = await generateJson({
    systemPrompt: withAppointment ? SYSTEM_PROMPT + APPOINTMENT_PROMPT : SYSTEM_PROMPT,
    prompt: `Conversation:\n${transcript}`,
    responseSchema: withAppointment
      ? {
          ...RESPONSE_SCHEMA,
          properties: { ...RESPONSE_SCHEMA.properties, appointment: APPOINTMENT_REQUEST_SCHEMA },
          // "appointment" has never been in the stated order; kept exactly so
          propertyOrder: Object.keys(RESPONSE_SCHEMA.properties),
        }
      : RESPONSE_SCHEMA,
    usage,
  })
  return analysisSchema.parse(raw)
}

type LeadRow = {
  id: string
  name: string | null
  phone: string | null
  service_requested: string | null
  budget: string | null
  branch: string | null
  confidence_score: number | null
  status: LeadStatus
  ai_extracted_data: LeadExtractedData | null
}

const LEAD_COLUMNS = 'id, name, phone, service_requested, budget, branch, confidence_score, status, ai_extracted_data'

// Matches BOT_HISTORY_LIMIT: the analysis sees as much as the bot does
const HISTORY_LIMIT = 20

const isClosed = (lead: LeadRow) => CLOSED_LEAD_STATUSES.includes(lead.status)

/**
 * What was said since the conversation's previous lead closed. Everything
 * before that belongs to the finished episode: analysing it again would turn
 * a returning customer's "thanks" into a new lead built from the old request.
 */
async function historySinceClosed(supabase: SupabaseClient, conversationId: string, closed: LeadRow): Promise<ChatTurn[]> {
  const { data: closing } = await supabase
    .from('lead_events')
    .select('created_at')
    .eq('lead_id', closed.id)
    .eq('event_type', 'status_changed')
    .in('to_value', CLOSED_LEAD_STATUSES)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle<{ created_at: string }>()

  let query = supabase
    .from('messages')
    .select('role, content')
    .eq('conversation_id', conversationId)
    .in('role', ['user', 'assistant', 'agent'])
    // In the order rows were written; the cut at the closing event stays a time, it is another table's
    .order('seq', { ascending: false })
    .limit(HISTORY_LIMIT)
  if (closing) query = query.gt('created_at', closing.created_at)

  const { data, error } = await query.returns<{ role: string; content: string }[]>()
  if (error) throw error
  return data.reverse().map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.content }))
}

/**
 * Analyzes a conversation and creates or updates its open lead. Runs after
 * the reply has been sent (webhook `after()`), with the secret-key client.
 *
 * A lead is one sales episode: only the conversation's open lead (not
 * showed_up / no_show / lost) is enriched. When there is none and the visitor
 * shows intent, a new lead is opened; a returning customer's name and phone
 * carry over from their previous lead.
 *
 * The AI may replace a value only while it's still the one the AI itself set
 * last time (the visitor changed their mind); anything the team edited stays.
 * Name and phone: when the bot answered, they are the ones code accepted
 * while answering (`contact`: checked before the reply, and already on the
 * lead); the analysis's own reading of them is kept as a trace only, so the
 * lead never holds a value the visitor was told nothing about. When it
 * didn't answer, nobody can ask again: the analysis's name is taken as given
 * and flagged when it isn't a full name, and its number only if it is one.
 * Appointments: when the bot answered, the reply path has already recorded
 * what the visitor asked for, and quoted it. When it didn't (`replied` false:
 * an agent has taken over, the message limit is reached, or the reply failed)
 * there is no reply to disagree with the record, so the appointment is read
 * here — through the same components and the same resolver — and stored
 * unconfirmed, marked as coming from the analysis.
 * Never throws.
 */
export async function detectLead({
  supabase,
  clientId,
  conversationId,
  sourceMessageId,
  history,
  replied,
  businessHours,
  contact = null,
}: {
  supabase: SupabaseClient
  clientId: string
  conversationId: string
  sourceMessageId: string | null
  history: ChatTurn[]
  /** The bot answered this message (so it's already counted as a message) */
  replied: boolean
  /** The branch's schedule: settles a bare hour ("at 9") in an appointment read here, and refuses a closed day */
  businessHours: HoursInput
  /** The name and number code accepted while answering; null when the bot didn't answer */
  contact?: ContactState | null
}) {
  try {
    // No AI cost without a usable subscription. Past the plan's messages the
    // bot is silent and analysis continues on a separate, capped allowance.
    if (!(await claimLeadAnalysis(supabase, clientId, replied))) return

    const loadLeads = async () => {
      const { data, error } = await supabase
        .from('leads')
        .select(LEAD_COLUMNS)
        .eq('conversation_id', conversationId)
        .order('created_at', { ascending: true })
        .returns<LeadRow[]>()
      if (error) throw error
      return data
    }

    const leads = await loadLeads()
    let existing = leads.find((lead) => !isClosed(lead)) ?? null
    /** The customer's latest finished episode, if they've been here before */
    const returningFrom = leads.findLast(isClosed) ?? null

    const turns = returningFrom ? await historySinceClosed(supabase, conversationId, returningFrom) : history
    if (!turns.some((turn) => turn.role === 'user')) return

    const { customer_upset: upset, ...analysis } = await analyzeConversation(
      turns,
      { operation: 'lead_analysis', clientId, conversationId },
      !replied
    )
    // Before anything about the lead: an upset customer need not be a lead at all
    if (upset) await raiseUpset(supabase, conversationId, sourceMessageId)
    // Nobody told the visitor anything, so it is never confirmed here
    const bookFromAnalysis = async () => {
      if (replied || !analysis.appointment) return
      await recordAppointment({
        leads: leadsOf(supabase, clientId, conversationId),
        sourceMessageId,
        request: analysis.appointment,
        autoConfirm: false,
        businessHours,
        source: 'analysis',
        contact: null,
      })
    }
    const phone = contact ? contact.phone : normalizePhone(analysis.phone)
    const name = contact ? contact.name : analysis.name
    const nameIncomplete = contact ? contact.nameIncomplete : name !== null && validateName(name) === null
    // What the analysis itself read stays as a trace, next to what was accepted
    const extracted: LeadExtractedData & { phone_raw: string | null } = {
      ...analysis,
      phone: normalizePhone(analysis.phone),
      phone_raw: analysis.phone,
      name_incomplete: nameIncomplete,
      accepted_name: name,
      accepted_phone: phone,
    }
    const fields = {
      name,
      phone,
      service_requested: analysis.service_requested,
      budget: analysis.budget,
      branch: analysis.branch,
    }

    if (!existing) {
      // A returning customer is already known: intent alone opens the lead
      const qualifies =
        analysis.is_lead &&
        analysis.confidence >= LEAD_CONFIDENCE_THRESHOLD &&
        (returningFrom !== null || phone !== null || name !== null)
      if (!qualifies) return

      const leadName = name ?? returningFrom?.name ?? null
      const { error } = await supabase.from('leads').insert({
        client_id: clientId,
        conversation_id: conversationId,
        source_message_id: sourceMessageId,
        ...fields,
        name: leadName,
        phone: phone ?? returningFrom?.phone ?? null,
        status: 'new',
        confidence_score: analysis.confidence,
        ai_extracted_data: extracted,
      })
      if (!error) {
        await fillContactName(supabase, conversationId, leadName)
        await bookFromAnalysis()
        return
      }
      // 23505: a concurrent analysis opened it first — enrich that one
      if (error.code !== '23505') throw error
      existing = (await loadLeads()).find((lead) => !isClosed(lead)) ?? null
      if (!existing) return
    }

    const previous = existing.ai_extracted_data ?? {}
    const patch: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(fields)) {
      const current = existing[key as keyof typeof fields]
      // Empty, or still the AI's own earlier value (not edited by the team)
      const own = key === 'name' ? (previous.accepted_name ?? previous.name) : key === 'phone' ? (previous.accepted_phone ?? previous.phone) : previous[key as keyof typeof fields]
      const aiOwned = !current || current === own
      // A row from before E.164 holds the local form of the same number:
      // that is not a change, and existing rows are not converted in passing
      const same = key === 'phone' ? normalizePhone(current) === value : value === current
      if (value && !same && aiOwned) patch[key] = value
    }

    // Always stored, even when nothing changes: the lead keeps a trace of
    // what the model understood from the latest message
    const { error } = await supabase
      .from('leads')
      .update({
        ...patch,
        confidence_score: Math.max(existing.confidence_score ?? 0, analysis.confidence),
        ai_extracted_data: extracted,
      })
      .eq('id', existing.id)
    if (error) throw error
    await fillContactName(supabase, conversationId, name)
    await bookFromAnalysis()
  } catch (error) {
    console.error('[lead-detection] failed', errorForLog(error))
  }
}

/**
 * THE UPSET ALERT (conversation_alert, 20261129100000): the analysis read the
 * customer's latest messages as angry, complaining or threatening to leave.
 * Recorded on the conversation with the message that raised it (its seq), and
 * only while no alert is standing and that message is newer than the one a
 * person last cleared the alert through: clearing is never undone by the
 * message it was cleared for. Tone only: nothing about the person is stored,
 * and nothing of it goes on the lead. Never throws.
 */
export async function raiseUpset(supabase: SupabaseClient, conversationId: string, sourceMessageId: string | null) {
  if (!sourceMessageId) return
  try {
    const { data: message, error: readError } = await supabase.from('messages').select('seq').eq('id', sourceMessageId).maybeSingle<{ seq: number }>()
    if (readError) throw readError
    if (!message) return
    const { error } = await supabase
      .from('conversations')
      .update({ upset_since: new Date().toISOString(), upset_message_seq: message.seq })
      .eq('id', conversationId)
      .is('upset_since', null)
      .or(`upset_cleared_through_seq.is.null,upset_cleared_through_seq.lt.${Number(message.seq)}`)
    if (error) throw error
  } catch (error) {
    console.error('[lead-detection] raising the upset alert failed', errorForLog(error))
  }
}

/** Shows the visitor's name in the inbox instead of "Visitor ABC123". */
async function fillContactName(supabase: SupabaseClient, conversationId: string, name: string | null) {
  if (!name) return
  await supabase
    .from('conversations')
    .update({ contact_name: name })
    .eq('id', conversationId)
    .is('contact_name', null)
}
