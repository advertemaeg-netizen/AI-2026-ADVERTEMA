import { describe, expect, it } from 'vitest'
import { withoutSpacedDashes } from '@/lib/ai/dashes'
import { STYLE_RULES } from '@/lib/ai/style-rules'

describe('a long dash with a space on both sides', () => {
  it('becomes the Arabic comma in Arabic text', () => {
    expect(withoutSpacedDashes('فرع المعادي — متاح السبت')).toBe('فرع المعادي، متاح السبت')
    expect(withoutSpacedDashes('فرع المعادي – متاح السبت')).toBe('فرع المعادي، متاح السبت')
  })
  it('becomes a comma otherwise', () => {
    expect(withoutSpacedDashes('The Maadi branch — open on Saturday')).toBe('The Maadi branch, open on Saturday')
    expect(withoutSpacedDashes('Open – Saturday')).toBe('Open, Saturday')
  })
  it('leaves a dash between digits, and one with a space on one side only', () => {
    expect(withoutSpacedDashes('من 9–5')).toBe('من 9–5')
    expect(withoutSpacedDashes('2026–2027')).toBe('2026–2027')
    expect(withoutSpacedDashes('word —word')).toBe('word —word')
    expect(withoutSpacedDashes('a-b - c')).toBe('a-b - c')
  })
  it('every spaced dash in a text', () => {
    expect(withoutSpacedDashes('a — b — c')).toBe('a, b, c')
  })
})

describe('the style block', () => {
  it('carries the corrected rule 9, not the first one', () => {
    expect(STYLE_RULES).toContain('How booking works is decided by the business')
    expect(STYLE_RULES).not.toContain('Do not answer it with phone numbers')
  })
})
