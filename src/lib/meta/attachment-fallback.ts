import {
  ATTACHMENT_IMAGE_AR,
  ATTACHMENT_OTHER_AR,
  ATTACHMENT_VOICE_OFF_AR,
  EPHEMERAL_MEDIA_AR,
  IMAGE_TOO_LARGE_AR,
  IMAGE_UNREADABLE_AR,
  MEDICAL_IMAGE_ACK_AR,
} from '@/lib/meta/whatsapp-notices-ar'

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

/**
 * WHAT A CUSTOMER IS TOLD ABOUT AN IMAGE THAT WAS LOOKED AT (the client has
 * switched image reading on: src/lib/meta/image.ts) and could not be answered
 * from. With the switch off none of these is ever sent: the fallback above is.
 *
 *   too_large    over 5 MB
 *   unreadable   not a file the assistant can open
 *   medical      an image the assistant does not comment on: the team reviews it
 *   view_once    a view-once image. NOT SENT YET: nothing in a delivery has
 *                been seen to say an image is view-once, so nothing can decide
 *                to send it. Kept with the others for when that is known.
 */
export type ImageReplyKind = 'too_large' | 'unreadable' | 'medical' | 'view_once'

const IMAGE_REPLIES_AR: Record<ImageReplyKind, string> = {
  too_large: IMAGE_TOO_LARGE_AR,
  unreadable: IMAGE_UNREADABLE_AR,
  medical: MEDICAL_IMAGE_ACK_AR,
  view_once: EPHEMERAL_MEDIA_AR,
}
const IMAGE_REPLIES_EN: Record<ImageReplyKind, string> = {
  too_large: "The image is too large and didn't open for me. Could you send a smaller one, or write what you need?",
  unreadable: "The image isn't clear on my side. Could you send it again, or write what you need?",
  medical: 'I got your image. Our team is the one who reviews these, and they will reply to you.',
  view_once: "That image opens only once and doesn't reach me. Could you send it as a normal image?",
}

export function imageReplyText(kind: ImageReplyKind, language: 'ar' | 'en'): string {
  return (language === 'ar' ? IMAGE_REPLIES_AR : IMAGE_REPLIES_EN)[kind]
}
