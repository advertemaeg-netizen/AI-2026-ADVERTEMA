import { ATTACHMENT_IMAGE_AR, ATTACHMENT_OTHER_AR, ATTACHMENT_VOICE_OFF_AR } from '@/lib/meta/whatsapp-notices-ar'

/**
 * WHAT A CUSTOMER GETS FOR SOMETHING THE ASSISTANT CANNOT READ, in one place
 * (19 December 2026), so that image understanding replaces this file's
 * decision and nothing around it.
 *
 *   image                                  → ATTACHMENT_IMAGE_AR
 *   voice note, voice switched off         → ATTACHMENT_VOICE_OFF_AR
 *   video, file, location, a shared post   → ATTACHMENT_OTHER_AR
 *   anything else that is not text
 *
 * The conversation is marked for a person with every one of them; the bot
 * stays on. A like or a sticker (the Messenger thumbs-up is an image with a
 * sticker_id: type 'sticker') and a reaction are not an attachment to
 * review: no reply, no mark. Words that came with an attachment are answered
 * as words, with no fallback text, and the mark is still set.
 */
export type FallbackKind = 'image' | 'voice' | 'other'

/** What a message of this type needs, or null when it needs nothing (text, a sticker or like, a reaction) */
export function fallbackKind(type: string): FallbackKind | null {
  if (type === 'text' || type === 'sticker' || type === 'reaction') return null
  if (type === 'image') return 'image'
  if (type === 'audio') return 'voice'
  return 'other'
}

const AR = { image: ATTACHMENT_IMAGE_AR, voice: ATTACHMENT_VOICE_OFF_AR, other: ATTACHMENT_OTHER_AR } as const
const EN = {
  image: "I got your image and I'll show it to our team. If you write what you need, I can help you right now.",
  voice: "Sorry, I can't play the voice note right now. Could you write what you need?",
  other: "I got your file and I'll show it to our team. If you write what you need, I can help you right now.",
} as const

export function fallbackText(kind: FallbackKind, language: 'ar' | 'en'): string {
  return (language === 'ar' ? AR : EN)[kind]
}

/** The longest gap between two fallbacks in one conversation */
export const FALLBACK_WINDOW_MS = 10 * 60_000
