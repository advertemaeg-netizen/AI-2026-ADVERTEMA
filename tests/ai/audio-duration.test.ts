import { describe, expect, it } from 'vitest'
import { audioSeconds, mp4Seconds, oggOpusSeconds } from '@/lib/ai/audio-duration'
import { MAX_TRANSCRIPT_CHARS, MAX_VOICE_SECONDS, VOICE_ROUNDING_SLACK_SECONDS, capTranscript, overVoiceLimit } from '@/lib/ai/voice-limits'

/**
 * HOW LONG A VOICE NOTE IS, FROM ITS BYTES (src/lib/ai/audio-duration.ts), and
 * the caps that duration meets (src/lib/ai/voice-limits.ts). Files are built
 * here, byte by byte: the owner's recordings are not committed. The reader
 * was also run against seven real WhatsApp voice notes (2026-12-17): it read
 * 5.54, 3.72, 11.32, 2.22, 3.00, 4.88 and 27.60 seconds where the API billed
 * 6, 4, 12, 3, 3, 5 and 28.
 */

/** `granule`: the sample count of the last packet that ended in the page, or 'none' for -1 (no packet ended in it) */
function oggPage({ granule, flags = 0, version = 0, payload }: { granule: number | 'none'; flags?: number; version?: number; payload: Buffer }) {
  const header = Buffer.alloc(27)
  header.write('OggS', 0, 'latin1')
  header[4] = version
  header[5] = flags
  if (granule === 'none') header.fill(0xff, 6, 14)
  else {
    header.writeUInt32LE(granule % 2 ** 32, 6)
    header.writeUInt32LE(Math.floor(granule / 2 ** 32), 10)
  }
  header[26] = 1
  return Buffer.concat([header, Buffer.from([payload.length]), payload])
}

function opusHead(preSkip: number) {
  const head = Buffer.alloc(19)
  head.write('OpusHead', 0, 'latin1')
  head[8] = 1
  head[9] = 1
  head.writeUInt16LE(preSkip, 10)
  head.writeUInt32LE(48_000, 12)
  return head
}

const opusFile = (samples: number, preSkip = 312, tail: Buffer[] = []) =>
  Buffer.concat([oggPage({ granule: 0, flags: 2, payload: opusHead(preSkip) }), oggPage({ granule: 0, payload: Buffer.alloc(40) }), oggPage({ granule: samples, flags: 4, payload: Buffer.alloc(40) }), ...tail])

function box(type: string, payload: Buffer) {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(8 + payload.length, 0)
  header.write(type, 4, 'latin1')
  return Buffer.concat([header, payload])
}

function mvhd(version: 0 | 1, timescale: number, duration: number) {
  if (version === 0) {
    const body = Buffer.alloc(100)
    body.writeUInt32BE(timescale, 12)
    body.writeUInt32BE(duration, 16)
    return box('mvhd', body)
  }
  const body = Buffer.alloc(112)
  body[0] = 1
  body.writeUInt32BE(timescale, 20)
  body.writeUInt32BE(Math.floor(duration / 2 ** 32), 24)
  body.writeUInt32BE(duration % 2 ** 32, 28)
  return box('mvhd', body)
}

const ftyp = () => box('ftyp', Buffer.from('M4A \0\0\0\0M4A mp42isom', 'latin1'))

describe('Opus in Ogg', () => {
  it('is the last page’s granule position less the pre-skip, at 48 kHz', () => {
    // 10 s of samples plus the 312 samples of pre-skip
    expect(oggOpusSeconds(opusFile(48_000 * 10 + 312))).toBeCloseTo(10, 5)
  })

  it('reads the pre-skip the file states', () => {
    expect(oggOpusSeconds(opusFile(48_000 * 4 + 1000, 1000))).toBeCloseTo(4, 5)
  })

  it('skips a last page that says no packet ended in it (granule -1) and reads the one before', () => {
    const unfinished = oggPage({ granule: 'none', payload: Buffer.alloc(30) })
    expect(oggOpusSeconds(opusFile(48_000 * 7 + 312, 312, [unfinished]))).toBeCloseTo(7, 5)
  })

  it('is not fooled by the letters OggS inside a page’s data', () => {
    const decoy = Buffer.concat([Buffer.from('OggS', 'latin1'), Buffer.from([9]), Buffer.alloc(40)])
    expect(oggOpusSeconds(opusFile(48_000 * 3 + 312, 312, [decoy]))).toBeCloseTo(3, 5)
  })

  it.each([
    ['an empty file', Buffer.alloc(0)],
    ['an Ogg file that is not Opus (no OpusHead)', oggPage({ granule: 48_000, payload: Buffer.from('\x01vorbis' + 'x'.repeat(20), 'latin1') })],
    ['a file cut off inside its first page', Buffer.from('OggS\0\x02', 'latin1')],
    ['a file with no samples after the pre-skip', opusFile(100, 312)],
  ])('%s is unknown, not zero', (_name, bytes) => {
    expect(oggOpusSeconds(bytes)).toBeNull()
  })
})

describe('m4a and mp4', () => {
  it('is the movie header’s duration over its timescale', () => {
    expect(mp4Seconds(Buffer.concat([ftyp(), box('moov', mvhd(0, 1000, 12_500))]))).toBeCloseTo(12.5, 5)
  })

  it('reads a version-1 header, whose duration is 64 bits', () => {
    expect(mp4Seconds(Buffer.concat([ftyp(), box('moov', mvhd(1, 44_100, 44_100 * 90))]))).toBeCloseTo(90, 5)
  })

  it('finds the moov box after the media data, where a recorder that streams puts it', () => {
    const mdat = box('mdat', Buffer.alloc(500))
    expect(mp4Seconds(Buffer.concat([ftyp(), mdat, box('moov', mvhd(0, 1000, 3000))]))).toBeCloseTo(3, 5)
  })

  it.each([
    ['a fragmented file that keeps no total (duration 0)', Buffer.concat([ftyp(), box('moov', mvhd(0, 1000, 0))])],
    ['a file with no moov', Buffer.concat([ftyp(), box('mdat', Buffer.alloc(50))])],
    ['a moov with no mvhd', Buffer.concat([ftyp(), box('moov', box('trak', Buffer.alloc(20)))])],
    ['a box that claims more than the file holds', Buffer.concat([ftyp(), Buffer.from([0, 0, 255, 255]), Buffer.from('moov', 'latin1'), Buffer.alloc(20)])],
    ['an empty file', Buffer.alloc(0)],
  ])('%s is unknown, not zero', (_name, bytes) => {
    expect(mp4Seconds(bytes)).toBeNull()
  })
})

describe('audioSeconds', () => {
  it('chooses the reader by what the bytes were sniffed as', () => {
    expect(audioSeconds(opusFile(48_000 * 5 + 312), 'audio/ogg')).toBeCloseTo(5, 5)
    expect(audioSeconds(Buffer.concat([ftyp(), box('moov', mvhd(0, 1000, 5000))]), 'audio/mp4')).toBeCloseTo(5, 5)
  })

  it.each(['audio/mpeg', 'audio/wav', 'audio/webm', 'audio/flac'])('a %s has no reader: unknown', (type) => {
    expect(audioSeconds(Buffer.alloc(200), type)).toBeNull()
  })

  it('a damaged file is unknown and throws nothing', () => {
    expect(audioSeconds(Buffer.from('OggS\0\x02garbage', 'latin1'), 'audio/ogg')).toBeNull()
  })
})

describe('the voice caps', () => {
  it('180 seconds, with two seconds of room for rounding', () => {
    expect(MAX_VOICE_SECONDS).toBe(180)
    expect(overVoiceLimit(180)).toBe(false)
    expect(overVoiceLimit(180 + VOICE_ROUNDING_SLACK_SECONDS)).toBe(false)
    expect(overVoiceLimit(183)).toBe(true)
  })

  it('a transcript within 3,000 characters is kept whole, trimmed', () => {
    expect(capTranscript('  مرحبا  ')).toEqual({ text: 'مرحبا', truncated: false })
    expect(capTranscript('ا'.repeat(MAX_TRANSCRIPT_CHARS))).toEqual({ text: 'ا'.repeat(MAX_TRANSCRIPT_CHARS), truncated: false })
  })

  it('a longer one is cut at 3,000 and says so', () => {
    const cut = capTranscript('ا'.repeat(MAX_TRANSCRIPT_CHARS + 500))
    expect(cut.truncated).toBe(true)
    expect(cut.text).toHaveLength(MAX_TRANSCRIPT_CHARS)
  })

  it('is never cut in the middle of a surrogate pair', () => {
    const cut = capTranscript('a'.repeat(MAX_TRANSCRIPT_CHARS - 1) + '😀' + 'b'.repeat(10))
    expect(cut.truncated).toBe(true)
    expect(cut.text).toBe('a'.repeat(MAX_TRANSCRIPT_CHARS - 1))
  })
})
