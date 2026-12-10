import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { ImageResponse } from 'next/og'
import { OG_ALT } from '@/site/metadata'

/**
 * The site's share image, one per locale, built at build time from the logo
 * (public/brand/mudrik-wordmark.svg), turquoise on ink. The file fills with
 * currentColor, which an image has no parent to resolve, so the colour is set
 * here. No words beyond the logo's own: those are the copy owner's. Every page
 * names it in its head (src/site/metadata.ts).
 */

const SIZE = { width: 1200, height: 630 }
const LOGO_WIDTH = 640
const LOGO_HEIGHT = Math.round((LOGO_WIDTH * 251.92) / 476.09)
// globals.css --ink and --turq
const INK = '#031E25'
const TURQ = '#00F5DF'

export function generateImageMetadata() {
  return [{ id: 'og', alt: OG_ALT, size: SIZE, contentType: 'image/png' }]
}

export default async function OpenGraphImage() {
  const svg = (await readFile(path.join(process.cwd(), 'public/brand/mudrik-wordmark.svg'), 'utf8')).replaceAll('currentColor', TURQ)
  const logo = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`
  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: INK,
        }}
      >
        <img src={logo} width={LOGO_WIDTH} height={LOGO_HEIGHT} alt="" />
      </div>
    ),
    SIZE
  )
}
