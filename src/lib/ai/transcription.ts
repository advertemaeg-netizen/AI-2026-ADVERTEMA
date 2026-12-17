import 'server-only'
import { aiFailureReason } from '@/lib/ai/provider'
import { ProviderError } from '@/lib/ai/providers/types'

/**
 * SPEECH TO TEXT (2026-12-17). OpenAI's gpt-transcribe, the model its guide
 * says to start with: gpt-4o-transcribe, gpt-4o-mini-transcribe and whisper-1
 * are deprecated and shut down on 2027-02-26. OpenAI is the processor already
 * declared to Meta. POST /v1/audio/transcriptions, a file up to 25 MB, billed
 * $0.0045 a minute.
 *
 * OBSERVED, NOT ASSUMED (the owner's seven WhatsApp voice notes, 2026-12-17,
 * and only those): an Opus-in-Ogg file is accepted as it arrives, with no
 * conversion; Egyptian Arabic came back readable; the language is detected
 * with no hint, so none is sent; the answer is {text, languages: [{code}],
 * usage: {type: 'duration', seconds}}. The seconds are what is billed, and
 * what ai_usage records. Messenger's and Instagram's containers are not yet
 * tested here.
 *
 * ONE ATTEMPT, plus one more for what is plainly transient: a call that
 * timed out once more, an overloaded answer (503) twice more, a little
 * later each time. Never a rate limit (429): another request meets the same
 * limit. A transcription is billed by the minute, so no other failure is
 * tried again.
 *
 * It returns the words as the model heard them. What to do with a transcript
 * that may be wrong is the pipeline's (src/lib/ai/prompts-ar.ts), and its
 * length cap is src/lib/ai/voice-limits.ts. Nothing of the audio or the text
 * is logged.
 */

const API_URL = 'https://api.openai.com/v1/audio/transcriptions'
const DEFAULT_MODEL = 'gpt-transcribe'
const TIMEOUT_MS = 60_000
const TIMEOUT_RETRIES = 1
const OVERLOAD_RETRIES = 2

export const transcriptionModel = () => process.env.OPENAI_TRANSCRIPTION_MODEL || DEFAULT_MODEL

export type Transcript = {
  text: string
  /** The audio's length as the API billed it; null if the answer carried none */
  seconds: number | null
  /** The language codes the model detected, as it gave them */
  languages: string[]
}

/** The file name tells the API the container: what the bytes were sniffed as, not what a server claimed */
const FILE_NAMES: Record<string, string> = {
  'audio/ogg': 'voice.ogg',
  'audio/mp4': 'voice.m4a',
  'audio/mpeg': 'voice.mp3',
  'audio/wav': 'voice.wav',
  'audio/webm': 'voice.webm',
  'audio/flac': 'voice.flac',
}

type TranscriptionResponse = {
  text?: unknown
  languages?: { code?: unknown }[]
  usage?: { type?: unknown; seconds?: unknown }
}

async function request(bytes: Buffer, mimeType: string): Promise<Transcript> {
  const apiKey = process.env.OPENAI_API_KEY
  if (!apiKey) throw new Error('OPENAI_API_KEY is not set')
  const form = new FormData()
  form.set('model', transcriptionModel())
  form.set('file', new Blob([new Uint8Array(bytes)], { type: mimeType }), FILE_NAMES[mimeType] ?? 'voice.ogg')
  const res = await fetch(API_URL, { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form, signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!res.ok) throw new ProviderError('OpenAI', res.status, (await res.text()).slice(0, 500))
  const data = (await res.json()) as TranscriptionResponse
  return {
    text: typeof data.text === 'string' ? data.text.trim() : '',
    seconds: typeof data.usage?.seconds === 'number' && Number.isFinite(data.usage.seconds) ? data.usage.seconds : null,
    languages: (data.languages ?? []).flatMap((l) => (typeof l.code === 'string' ? [l.code] : [])),
  }
}

export async function transcribeAudio({ bytes, mimeType }: { bytes: Buffer; mimeType: string }): Promise<Transcript> {
  let timeouts = 0
  let overloads = 0
  for (;;) {
    try {
      return await request(bytes, mimeType)
    } catch (error) {
      const reason = aiFailureReason(error)
      if (reason === 'timeout' && timeouts < TIMEOUT_RETRIES) {
        timeouts += 1
        continue
      }
      if (reason === 'overloaded' && overloads < OVERLOAD_RETRIES) {
        overloads += 1
        await new Promise((resolve) => setTimeout(resolve, 500 * overloads))
        continue
      }
      throw error
    }
  }
}
