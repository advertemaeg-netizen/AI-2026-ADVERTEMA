/**
 * HOW LONG A VOICE NOTE IS, FROM ITS BYTES, BEFORE ANY MONEY IS SPENT ON IT
 * (2026-12-17). Two containers, the two that arrive: Opus in Ogg (every
 * WhatsApp voice note) and ISO base media, m4a and mp4 (what Messenger and
 * Instagram are expected to send; the live probe settles it). No dependency,
 * a few dozen lines each.
 *
 * `null` means "cannot be read", never "zero": a container nobody wrote a
 * reader for, a fragmented mp4 that keeps no total, a damaged file. The
 * caller does not refuse on null (src/lib/ai/voice-limits.ts): it sends the
 * file, and the cap is applied to the seconds the transcription returns.
 * One odd container must not switch voice off for a whole channel.
 */

/** The seconds in an Opus-in-Ogg file: the last page's granule position, less the pre-skip, at Opus's fixed 48 kHz */
export function oggOpusSeconds(bytes: Buffer): number | null {
  // The first page carries the OpusHead packet: 'OpusHead', version, channels, then the pre-skip (u16 LE)
  const head = bytes.indexOf('OpusHead')
  if (head < 0 || head > 300 || bytes.length < head + 12) return null
  const preSkip = bytes.readUInt16LE(head + 10)

  // The last page that is a page: its capture pattern, version 0, and a granule position that says a packet ended in it (-1 says none did)
  let at = bytes.length
  for (let tries = 0; tries < 16; tries += 1) {
    at = bytes.lastIndexOf('OggS', at - 1)
    if (at < 0 || at + 14 > bytes.length) return null
    if (bytes[at + 4] !== 0) continue
    const low = bytes.readUInt32LE(at + 6)
    const high = bytes.readUInt32LE(at + 10)
    if (low === 0xffffffff && high === 0xffffffff) continue
    const samples = high * 2 ** 32 + low - preSkip
    return samples > 0 ? samples / 48_000 : null
  }
  return null
}

/** The seconds in an m4a or mp4: the movie header's duration over its timescale; null when the file keeps no total (a fragmented one) */
export function mp4Seconds(bytes: Buffer): number | null {
  const moov = findBox(bytes, 0, bytes.length, 'moov')
  if (!moov) return null
  const mvhd = findBox(bytes, moov.start, moov.end, 'mvhd')
  if (!mvhd) return null
  const version = bytes[mvhd.start]
  let timescale: number
  let duration: number
  if (version === 0 && mvhd.end - mvhd.start >= 20) {
    timescale = bytes.readUInt32BE(mvhd.start + 12)
    duration = bytes.readUInt32BE(mvhd.start + 16)
  } else if (version === 1 && mvhd.end - mvhd.start >= 32) {
    timescale = bytes.readUInt32BE(mvhd.start + 20)
    duration = bytes.readUInt32BE(mvhd.start + 24) * 2 ** 32 + bytes.readUInt32BE(mvhd.start + 28)
  } else {
    return null
  }
  return timescale > 0 && duration > 0 ? duration / timescale : null
}

/** The payload of the first box of this type among the boxes in [from, to), or null */
function findBox(bytes: Buffer, from: number, to: number, type: string): { start: number; end: number } | null {
  let at = from
  while (at + 8 <= to) {
    let size = bytes.readUInt32BE(at)
    let header = 8
    if (size === 1) {
      if (at + 16 > to) return null
      size = bytes.readUInt32BE(at + 8) * 2 ** 32 + bytes.readUInt32BE(at + 12)
      header = 16
    } else if (size === 0) {
      size = to - at
    }
    if (size < header || at + size > to) return null
    if (bytes.toString('latin1', at + 4, at + 8) === type) return { start: at + header, end: at + size }
    at += size
  }
  return null
}

/** The seconds in a file of the type its bytes name (sniffMedia), or null when that cannot be read */
export function audioSeconds(bytes: Buffer, mimeType: string): number | null {
  try {
    if (mimeType === 'audio/ogg') return oggOpusSeconds(bytes)
    if (mimeType === 'audio/mp4') return mp4Seconds(bytes)
  } catch {
    // A truncated or damaged file reads as unknown, not as a failure
  }
  return null
}
