/**
 * HOW MUCH VOICE IS READ (2026-12-17, agreed with the owner). Three numbers
 * and the rules that apply them.
 *
 *   180 seconds    the longest voice note read. Over it: not transcribed
 *   1.5 MB         the most bytes fetched, whatever the duration says: the
 *                  ceiling that holds when a file's duration cannot be read
 *   3,000 chars    the most transcript kept and given to the model: about
 *                  three minutes of Egyptian speech is 450 to 550 words
 *
 * A DURATION THAT CANNOT BE READ IS NOT A REFUSAL. A file under the byte
 * ceiling whose container nobody wrote a reader for is sent, and the cap is
 * applied to the seconds the transcription returns (those are what is billed
 * too). Refusing it would switch voice off for a whole channel the day one
 * client's phone records a container we did not expect.
 */

export const MAX_VOICE_SECONDS = 180
export const MAX_VOICE_BYTES = 1_500_000
export const MAX_TRANSCRIPT_CHARS = 3_000
/** A file's own duration has fractions and the API bills whole seconds: the cap allows this much over */
export const VOICE_ROUNDING_SLACK_SECONDS = 2

/** Whether a duration, from the file or from the API, is past the cap */
export function overVoiceLimit(seconds: number): boolean {
  return seconds > MAX_VOICE_SECONDS + VOICE_ROUNDING_SLACK_SECONDS
}

/** The transcript as it is kept and given to the model, cut at the cap with `truncated` saying so */
export function capTranscript(text: string): { text: string; truncated: boolean } {
  const trimmed = text.trim()
  if (trimmed.length <= MAX_TRANSCRIPT_CHARS) return { text: trimmed, truncated: false }
  // Never in the middle of a surrogate pair
  let end = MAX_TRANSCRIPT_CHARS
  const code = trimmed.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return { text: trimmed.slice(0, end).trimEnd(), truncated: true }
}
