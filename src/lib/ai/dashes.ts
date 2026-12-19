/**
 * A LONG DASH WITH A SPACE ON BOTH SIDES IS NOT HOW A PERSON TYPES A CHAT
 * MESSAGE (style rule 2, src/lib/ai/style-rules.ts). The model is told not to
 * write one; this is the guard for when it does, on every direct message the
 * bot sends: " — " and " – " become "، " in Arabic text and ", " otherwise.
 * A dash between digits ("2026–2027", "9–5") has no space around it and is
 * left alone, as is one with a space on one side only.
 */
const SPACED_DASH = /[ \t]+[—–][ \t]+/g
const ARABIC_LETTER = /[؀-ۿ]/

export function withoutSpacedDashes(text: string): string {
  return text.replace(SPACED_DASH, ARABIC_LETTER.test(text) ? '، ' : ', ')
}
