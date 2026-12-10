import { cn } from '@/lib/utils'

// public/brand/mudrik-wordmark.svg: docs/brand/wordmark.svg as it stands
// (مُدرك above mudrik.ai), 476.09 × 251.92
const LOGO_RATIO = 476.09 / 251.92

/**
 * The logo, as the file and nothing else: scaled, never redrawn. Coloured by
 * CSS (text-foreground on light, text-turq on ink): the SVG is a mask over
 * currentColor, so one file serves both.
 *
 * `box` is the height it takes in the layout, kept from the logo before it so
 * no header changed height; the margin above and below is what is left of it.
 * `side` is the margin at each side.
 */
export function BrandLogo({ height = 40, box = 70, side = 23, className }: { height?: number; box?: number; side?: number; className?: string }) {
  const mask = 'url(/brand/mudrik-wordmark.svg) center / contain no-repeat'
  return (
    <span
      role="img"
      aria-label="Mudrik AI"
      className={cn('block shrink-0 bg-current', className)}
      style={{ height, width: height * LOGO_RATIO, margin: `${(box - height) / 2}px ${side}px`, mask, WebkitMask: mask }}
    />
  )
}
