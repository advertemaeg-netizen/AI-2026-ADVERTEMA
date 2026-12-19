import { z } from 'zod'

export const BOT_TONES = ['friendly', 'professional', 'formal', 'casual'] as const
export const BOT_LANGUAGES = ['ar', 'en', 'both'] as const
// Saturday first — the usual business week in Egypt and the Gulf
export const WEEK_DAYS = ['sat', 'sun', 'mon', 'tue', 'wed', 'thu', 'fri'] as const
export const BOT_TIMEZONES = [
  'Africa/Cairo',
  'Asia/Riyadh',
  'Asia/Dubai',
  'Asia/Kuwait',
  'Asia/Qatar',
  'Asia/Amman',
  'Europe/London',
] as const

/**
 * The booking shape is the business's. 'appointment': a day and a time.
 * 'day_only': a day, first come first served; no time is asked for or
 * confirmed. 'none': the bot never books; it takes the name and phone and the
 * team follows up. Unset (null): it follows the opening hours (effectiveBookingMode).
 */
export const BOOKING_MODES = ['appointment', 'day_only', 'none'] as const
/** How much of a name is enough: whatever the visitor gives, or at least two words */
export const NAME_STRICTNESS = ['single', 'two_parts'] as const

export type BotTone = (typeof BOT_TONES)[number]
export type BotLanguage = (typeof BOT_LANGUAGES)[number]
export type WeekDay = (typeof WEEK_DAYS)[number]
export type BookingMode = (typeof BOOKING_MODES)[number]
export type NameStrictness = (typeof NAME_STRICTNESS)[number]

export const SYSTEM_PROMPT_MAX = 4000
export const MESSAGE_MAX = 500

/**
 * Sent when the AI call fails. Not the fallback message ("I don't have this
 * information"): the answer may well be in the knowledge base, the service is
 * down. Same text as the column's default.
 */
export const DEFAULT_SERVICE_UNAVAILABLE_MESSAGE =
  'فيه ضغط على النظام دلوقتي ومش قادر أرد. الفريق هيشوف رسالتك ويرد عليك قريب — ولو مستعجل اتصل بينا.'

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'invalidTime')

const dayHours = z.object({ open: z.boolean(), from: time, to: time })

export const businessHoursSchema = z.object({
  enabled: z.boolean(),
  timezone: z.enum(BOT_TIMEZONES),
  // A closing time earlier than the opening time means it closes after midnight
  days: z.object(Object.fromEntries(WEEK_DAYS.map((day) => [day, dayHours])) as Record<WeekDay, typeof dayHours>),
})

/** Editable settings — shared by the form (client) and the server action. */
export const botSettingsSchema = z.object({
  system_prompt: z.string().trim().min(1, 'required').max(SYSTEM_PROMPT_MAX, 'tooLong'),
  tone: z.enum(BOT_TONES),
  language: z.enum(BOT_LANGUAGES),
  temperature: z.number().min(0).max(1),
  max_response_length: z.number().int().min(100).max(2000),
  welcome_message: z.string().trim().min(1, 'required').max(MESSAGE_MAX, 'tooLong'),
  fallback_message: z.string().trim().min(1, 'required').max(MESSAGE_MAX, 'tooLong'),
  service_unavailable_message: z.string().trim().min(1, 'required').max(MESSAGE_MAX, 'tooLong'),
  auto_confirm_appointments: z.boolean(),
  business_hours: businessHoursSchema.nullable(),
  booking_mode: z.enum(BOOKING_MODES).nullable(),
  name_strictness: z.enum(NAME_STRICTNESS),
  // Off until a client switches them on: off is today's behaviour exactly (a voice note or an image is stored as a placeholder and answered "text only")
  understand_voice: z.boolean(),
  understand_images: z.boolean(),
  // The automatic follow-up on Messenger and Instagram (src/lib/follow-up.ts): off until a client switches it on
  follow_up_enabled: z.boolean(),
  follow_up_first_delay_minutes: z.union([z.literal(30), z.literal(60), z.literal(180)]),
  follow_up_second: z.boolean(),
})

/** How long after the assistant's last reply the first follow-up goes, in minutes, and the key each is labelled by (botSettings.followUpDelays) */
export const FOLLOW_UP_DELAYS = [30, 60, 180] as const
export type FollowUpDelay = (typeof FOLLOW_UP_DELAYS)[number]
export const FOLLOW_UP_DELAY_KEY: Record<FollowUpDelay, '30m' | '1h' | '3h'> = { 30: '30m', 60: '1h', 180: '3h' }
export const DEFAULT_FOLLOW_UP_DELAY: FollowUpDelay = 60

export type BotSettingsInput = z.infer<typeof botSettingsSchema>
export type BusinessHours = z.infer<typeof businessHoursSchema>

/**
 * The booking shape in force. A business that hasn't chosen one gets
 * appointments once it has entered opening hours, and none before: a bot
 * with no hours to check has nothing to offer a time against.
 */
export function effectiveBookingMode(settings: Pick<BotSettingsInput, 'booking_mode' | 'business_hours'>): BookingMode {
  return settings.booking_mode ?? (settings.business_hours?.enabled ? 'appointment' : 'none')
}

export type BotSettings = BotSettingsInput & { client_id: string }

export const DEFAULT_BUSINESS_HOURS: BusinessHours = {
  enabled: false,
  timezone: 'Africa/Cairo',
  days: Object.fromEntries(
    WEEK_DAYS.map((day) => [day, { open: day !== 'fri', from: '09:00', to: '17:00' }])
  ) as BusinessHours['days'],
}

export type BotSettingsActionResult =
  | { ok: true }
  | { ok: false; error: 'unauthorized' | 'forbidden' | 'notFound' | 'validation' | 'impersonating' | 'unknown' }
