import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { aiFailureReason } from '@/lib/ai/provider'
import { audioSeconds } from '@/lib/ai/audio-duration'
import { transcribeAudio, transcriptionModel } from '@/lib/ai/transcription'
import { recordTranscriptionUsage } from '@/lib/ai/usage'
import { MAX_VOICE_BYTES, capTranscript, overVoiceLimit } from '@/lib/ai/voice-limits'
import { fetchMedia, type MediaPlatform } from '@/lib/meta/media'
import type { InboundMedia } from '@/lib/meta/webhook'
import { errorForLog } from '@/lib/log'

/**
 * A VOICE NOTE, FROM META'S MEDIA TO THE WORDS IT SAID (2026-12-17). The
 * audio is fetched, measured, transcribed and dropped: it is never written
 * anywhere, here or in storage. What comes out is a transcript, or one of
 * four reasons there is none, each of which has its own reply to the
 * customer (src/lib/meta/inbound.ts):
 *
 *   fetch_failed  Meta would not hand it over, or the transcription failed:
 *                 ours to flag (needs_human_reason media_failed)
 *   unsupported   a file type we do not read: the "text only" reply, as before
 *   too_long      over 180 seconds, by the file's own length when it can be
 *                 read and otherwise by the seconds the API returned
 *   unclear       the transcription had no words: the customer's to fix (not
 *                 flagged): record it again, or type
 *
 * A DURATION THAT CANNOT BE READ IS NOT A REFUSAL (voice-limits.ts): a file
 * under the byte ceiling is sent, and the cap is applied to the seconds the
 * API returns. Those seconds are what is billed, so they are recorded
 * (ai_usage, operation 'transcription') whatever the transcript turns out
 * to be, a too-long one included.
 *
 * NEVER LOGGED: the audio, the transcript, the media id or URL.
 */

const SOURCE = 'meta/voice'

export type VoiceRead =
  | { ok: true; text: string; seconds: number | null; truncated: boolean; languages: string[]; voice: boolean }
  | { ok: false; kind: 'fetch_failed' | 'unsupported' | 'too_long' | 'unclear'; reason: string }

export async function readVoiceNote({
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
}): Promise<VoiceRead> {
  const fetched = await fetchMedia({ supabase, channelId, platform, media, kind: 'audio', maxBytes: MAX_VOICE_BYTES })
  if (!fetched.ok) {
    if (fetched.reason === 'too_large') return { ok: false, kind: 'too_long', reason: 'bytes' }
    if (fetched.reason === 'unsupported_type') return { ok: false, kind: 'unsupported', reason: fetched.reason }
    return { ok: false, kind: 'fetch_failed', reason: fetched.reason }
  }

  const length = audioSeconds(fetched.bytes, fetched.mimeType)
  if (length !== null && overVoiceLimit(length)) return { ok: false, kind: 'too_long', reason: 'duration' }

  let transcript: Awaited<ReturnType<typeof transcribeAudio>>
  try {
    transcript = await transcribeAudio({ bytes: fetched.bytes, mimeType: fetched.mimeType })
  } catch (error) {
    console.error(`[${SOURCE}] transcription failed`, { channelId, conversationId, reason: aiFailureReason(error), error: errorForLog(error) })
    return { ok: false, kind: 'fetch_failed', reason: `transcription_${aiFailureReason(error)}` }
  }
  // Billed, so recorded, whatever it turns out to say
  if (transcript.seconds !== null) void recordTranscriptionUsage({ clientId, conversationId }, transcriptionModel(), transcript.seconds)

  if (transcript.seconds !== null && overVoiceLimit(transcript.seconds)) return { ok: false, kind: 'too_long', reason: 'billed_seconds' }
  const { text, truncated } = capTranscript(transcript.text)
  if (!text) return { ok: false, kind: 'unclear', reason: 'empty' }
  return { ok: true, text, seconds: transcript.seconds, truncated, languages: transcript.languages, voice: media.voice === true }
}
