import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProviderError } from '@/lib/ai/providers/types'
import { transcribeAudio, transcriptionModel } from '@/lib/ai/transcription'
import { mockTranscription, transcriptionAnswer, transcriptionCalls } from '../harness/helpers'

/**
 * SPEECH TO TEXT (src/lib/ai/transcription.ts): gpt-transcribe, the file as
 * sniffed, no language hint, the seconds the API bills, one more try for what
 * is plainly transient and none for anything else.
 */

const AUDIO = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(64)])
const WORDS = 'السلام عليكم، عايز أعرف الأسعار'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout'] })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const overloaded = () => Response.json({ error: { message: 'The server is overloaded' } }, { status: 503 })

/** Runs the call, letting the retry waits pass */
async function run(call: Promise<unknown>) {
  const settled = call.then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  )
  await vi.advanceTimersByTimeAsync(5_000)
  return settled
}

describe('transcribeAudio', () => {
  it('posts the file to the transcription endpoint with the key, the model and nothing else, and returns the words, seconds and languages', async () => {
    mockTranscription(() => transcriptionAnswer(`  ${WORDS}  `, 6, ['ar']))

    const result = await run(transcribeAudio({ bytes: AUDIO, mimeType: 'audio/ogg' }))

    expect(result).toEqual({ value: { text: WORDS, seconds: 6, languages: ['ar'] } })
    expect(transcriptionCalls).toHaveLength(1)
    expect(transcriptionCalls[0].url).toBe('https://api.openai.com/v1/audio/transcriptions')
    expect(transcriptionCalls[0].headers.authorization).toBe('Bearer test-key')
    // No language hint: the model detects it, and a wrong hint would be worse than none
    expect(transcriptionCalls[0].fields).toEqual({ model: 'gpt-transcribe' })
    expect(transcriptionCalls[0].file).toEqual({ name: 'voice.ogg', type: 'audio/ogg', size: AUDIO.length })
  })

  it('names an m4a by its container, whatever a server said', async () => {
    mockTranscription(() => transcriptionAnswer(WORDS))
    await run(transcribeAudio({ bytes: AUDIO, mimeType: 'audio/mp4' }))
    expect(transcriptionCalls[0].file).toMatchObject({ name: 'voice.m4a', type: 'audio/mp4' })
  })

  it('the model is gpt-transcribe unless OPENAI_TRANSCRIPTION_MODEL says otherwise', async () => {
    expect(transcriptionModel()).toBe('gpt-transcribe')
    vi.stubEnv('OPENAI_TRANSCRIPTION_MODEL', 'gpt-transcribe-2')
    mockTranscription(() => transcriptionAnswer(WORDS))
    await run(transcribeAudio({ bytes: AUDIO, mimeType: 'audio/ogg' }))
    expect(transcriptionCalls[0].fields.model).toBe('gpt-transcribe-2')
  })

  it('an answer with no usage has no seconds, and an answer with no words has an empty text', async () => {
    mockTranscription(() => transcriptionAnswer('', null, []))
    expect(await run(transcribeAudio({ bytes: AUDIO, mimeType: 'audio/ogg' }))).toEqual({ value: { text: '', seconds: null, languages: [] } })
  })

  it('an overloaded answer (503) is tried twice more, then it throws', async () => {
    mockTranscription(() => overloaded())
    const result = (await run(transcribeAudio({ bytes: AUDIO, mimeType: 'audio/ogg' }))) as { error: unknown }
    expect(transcriptionCalls).toHaveLength(3)
    expect(result.error).toBeInstanceOf(ProviderError)
    expect((result.error as ProviderError).status).toBe(503)
  })

  it('an overloaded answer that clears is not an error', async () => {
    let calls = 0
    mockTranscription(() => (++calls < 3 ? overloaded() : transcriptionAnswer(WORDS, 4)))
    expect(await run(transcribeAudio({ bytes: AUDIO, mimeType: 'audio/ogg' }))).toMatchObject({ value: { text: WORDS, seconds: 4 } })
    expect(transcriptionCalls).toHaveLength(3)
  })

  it('a call that timed out is tried once more', async () => {
    let calls = 0
    mockTranscription(() => {
      if (++calls === 1) throw new DOMException('timed out', 'TimeoutError')
      return transcriptionAnswer(WORDS)
    })
    expect(await run(transcribeAudio({ bytes: AUDIO, mimeType: 'audio/ogg' }))).toMatchObject({ value: { text: WORDS } })
    expect(transcriptionCalls).toHaveLength(2)
  })

  it('two timeouts in a row throw', async () => {
    mockTranscription(() => {
      throw new DOMException('timed out', 'TimeoutError')
    })
    const result = (await run(transcribeAudio({ bytes: AUDIO, mimeType: 'audio/ogg' }))) as { error: Error }
    expect(result.error.name).toBe('TimeoutError')
    expect(transcriptionCalls).toHaveLength(2)
  })

  it.each([
    [429, 'a rate limit: another request meets the same limit'],
    [400, 'a refused file: asking again changes nothing'],
    [500, 'any other failure: a transcription is billed by the minute'],
  ])('a %i is not tried again (%s)', async (status) => {
    mockTranscription(() => Response.json({ error: { message: 'no' } }, { status }))
    const result = (await run(transcribeAudio({ bytes: AUDIO, mimeType: 'audio/ogg' }))) as { error: ProviderError }
    expect(result.error.status).toBe(status)
    expect(transcriptionCalls).toHaveLength(1)
  })

  it('writes nothing of the audio or the words to the log', async () => {
    const spies = (['info', 'warn', 'error', 'log'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}))
    mockTranscription(() => transcriptionAnswer(WORDS))
    await run(transcribeAudio({ bytes: AUDIO, mimeType: 'audio/ogg' }))
    expect(JSON.stringify(spies.flatMap((spy) => spy.mock.calls))).not.toContain(WORDS)
  })

  it('without a key it does not call out', async () => {
    vi.stubEnv('OPENAI_API_KEY', '')
    mockTranscription(() => transcriptionAnswer(WORDS))
    const result = (await run(transcribeAudio({ bytes: AUDIO, mimeType: 'audio/ogg' }))) as { error: Error }
    expect(result.error.message).toMatch(/OPENAI_API_KEY/)
    expect(transcriptionCalls).toHaveLength(0)
  })
})
