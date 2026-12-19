import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { IMAGE_READ_PROMPT, IMAGE_READ_SCHEMA, MAX_IMAGE_BYTES, imageDetail, imageOutcome, type ImageOutcome } from '@/lib/ai/image-read'
import { aiFailureReason, canReadImages, readImageJson } from '@/lib/ai/provider'
import { fetchMedia, type MediaPlatform } from '@/lib/meta/media'
import type { InboundMedia } from '@/lib/meta/webhook'
import { errorForLog } from '@/lib/log'

/**
 * AN IMAGE, FROM META'S MEDIA TO WHAT CODE DOES ABOUT IT (19 December 2026),
 * as src/lib/meta/voice.ts is for a voice note. The image is fetched into
 * memory (20 seconds, 5 MB), sent to the provider once (30 seconds, no
 * retry) and dropped: it is never written to a disk, a bucket or a log, here
 * or anywhere. What comes out is an outcome (src/lib/ai/image-read.ts: the
 * category decides what is kept and said), or one of three reasons there is
 * none:
 *
 *   too_large    over 5 MB: the customer is asked for a smaller one
 *   unreadable   not a JPEG, PNG or WebP by its own bytes (an iPhone's HEIC, a
 *                GIF, a damaged file): the customer is asked to send it again
 *   failed       anything else (Meta would not hand it over, a timeout, the
 *                provider failed or answered something unusable): what the
 *                customer got before images were read, and the mark
 *
 * NEVER LOGGED: the image, the media id or URL, the model's answer. Logged:
 * the channel, the conversation, the failure's reason.
 */

const SOURCE = 'meta/image'

export type ImageRead = { ok: true; outcome: ImageOutcome } | { ok: false; kind: 'too_large' | 'unreadable' | 'failed'; reason: string }

export async function readCustomerImage({
  supabase,
  channelId,
  clientId,
  conversationId,
  platform,
  media,
}: {
  supabase: SupabaseClient
  channelId: string
  clientId: string
  conversationId: string
  platform: MediaPlatform
  media: InboundMedia
}): Promise<ImageRead> {
  if (!canReadImages()) return { ok: false, kind: 'failed', reason: 'provider_reads_no_images' }
  const fetched = await fetchMedia({ supabase, channelId, platform, media, kind: 'image', maxBytes: MAX_IMAGE_BYTES })
  if (!fetched.ok) {
    if (fetched.reason === 'too_large') return { ok: false, kind: 'too_large', reason: fetched.reason }
    if (fetched.reason === 'unsupported_type') return { ok: false, kind: 'unreadable', reason: fetched.reason }
    return { ok: false, kind: 'failed', reason: fetched.reason }
  }
  try {
    const { json } = await readImageJson({
      systemPrompt: IMAGE_READ_PROMPT,
      image: { bytes: fetched.bytes, mimeType: fetched.mimeType },
      detail: imageDetail(),
      responseSchema: IMAGE_READ_SCHEMA,
      usage: { operation: 'image_read', clientId, conversationId },
    })
    return { ok: true, outcome: imageOutcome(json) }
  } catch (error) {
    // The error's own text can quote the model's answer: only its kind is logged
    console.error(`[${SOURCE}] reading the image failed`, { channelId, conversationId, reason: aiFailureReason(error), error: error instanceof Error ? error.name : errorForLog(error) })
    return { ok: false, kind: 'failed', reason: `read_${aiFailureReason(error)}` }
  }
}
