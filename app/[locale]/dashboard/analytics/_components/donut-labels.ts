/**
 * Where each slice's label sits around the channels donut. The chart's box is
 * 224px square (h-56): the ring is drawn small enough to leave the labels room
 * inside it, so nothing else on the page moves.
 */
export const DONUT = { size: 224, outer: 68, inner: 45, labelRadius: 92 } as const

/** A label: the channel's glyph over its share */
export const LABEL = { width: 36, height: 30 } as const

/** Labels this far apart round the label circle cannot overlap, wherever on it they are */
const MIN_GAP_DEGREES = 32

/**
 * One angle per slice, in degrees, counterclockwise from three o'clock (as the
 * pie draws them): `at` is the middle of the slice, `label` where its label
 * goes. They differ only where thin neighbours would print over each other,
 * and then both are pushed apart.
 */
export function labelAngles(values: number[]): { at: number; label: number }[] {
  const total = values.reduce((sum, v) => sum + v, 0)
  let before = 0
  const at = values.map((v) => {
    const middle = ((before + v / 2) / total) * 360
    before += v
    return middle
  })
  const label = [...at]
  for (let pass = 0; pass < 200; pass++) {
    let moved = false
    for (let i = 0; i < label.length && label.length > 1; i++) {
      const next = (i + 1) % label.length
      const gap = label[next] + (next === 0 ? 360 : 0) - label[i]
      if (gap >= MIN_GAP_DEGREES - 0.01) continue
      const push = (MIN_GAP_DEGREES - gap) / 2
      label[i] -= push
      label[next] += push
      moved = true
    }
    if (!moved) break
  }
  return at.map((angle, i) => ({ at: angle, label: label[i] }))
}

/** The point at `radius` and `angle` from the donut's centre, on the screen (y downwards) */
export function pointAt(radius: number, angle: number) {
  const radians = (angle * Math.PI) / 180
  return { x: DONUT.size / 2 + radius * Math.cos(radians), y: DONUT.size / 2 - radius * Math.sin(radians) }
}
