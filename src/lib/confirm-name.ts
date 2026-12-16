/**
 * THE TYPED NAME THAT CONFIRMS A DELETE: ADMINS TYPE WHAT THEY SEE (2026-12-16).
 *
 * In production "Students" was refused and a name beginning with an invisible
 * character could not be typed at all. Both sides are compared as they look:
 * invisible and directional marks removed, runs of whitespace (no-break and
 * ideographic spaces among them) collapsed to one, ends trimmed, and composed
 * and decomposed letters made one (أ typed as ا + hamza). Case still counts.
 *
 * Pure: the button (to enable itself) and the server (to decide) use the same.
 */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu

export function visibleName(value: string): string {
  return value.normalize('NFC').replace(INVISIBLE, '').replace(/\s+/gu, ' ').trim()
}

/** What the admin has to type. A name with nothing visible in it can't be typed: the slug, shown on the same row, is asked for instead. */
export function confirmTarget(name: string, slug: string): string {
  return visibleName(name) || slug
}

export function confirmsName(typed: string, name: string, slug = ''): boolean {
  const target = confirmTarget(name, slug)
  return target !== '' && visibleName(typed) === visibleName(target)
}
