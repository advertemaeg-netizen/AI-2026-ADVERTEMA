import { describe, expect, it } from 'vitest'
import { DONUT, LABEL, labelAngles, pointAt } from '../../app/[locale]/dashboard/analytics/_components/donut-labels'

/** The channels donut: a label per slice, none printed over another, none outside the chart's box */

/** Every split of four channels' worth of conversations, thin slices side by side included */
const SIZES = [1, 5, 20, 100, 1000]
const splits = [2, 3, 4].flatMap((n) => Array.from({ length: SIZES.length ** n }, (_, i) => Array.from({ length: n }, (_, k) => SIZES[Math.floor(i / SIZES.length ** k) % SIZES.length])))

const boxes = (values: number[]) =>
  labelAngles(values).map(({ label }) => {
    const { x, y } = pointAt(DONUT.labelRadius, label)
    return { left: x - LABEL.width / 2, right: x + LABEL.width / 2, top: y - LABEL.height / 2, bottom: y + LABEL.height / 2 }
  })

describe('the donut’s slice labels', () => {
  it('never overlap and stay inside the chart, whatever the split', () => {
    for (const values of splits) {
      const placed = boxes(values)
      placed.forEach((a, i) => {
        expect(a.left >= 0 && a.right <= DONUT.size && a.top >= 0 && a.bottom <= DONUT.size, `outside: ${values}`).toBe(true)
        for (const b of placed.slice(i + 1)) expect(a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom, `overlap: ${values}`).toBe(false)
      })
    }
  })

  it('a label stays at its slice’s middle unless a neighbour is too near', () => {
    for (const { at, label } of labelAngles([40, 30, 20, 10])) expect(label).toBeCloseTo(at, 5)
    const thin = labelAngles([970, 12, 10, 8])
    expect(thin.slice(1).some(({ at, label }) => Math.abs(label - at) > 5)).toBe(true)
    // Nudged, they keep the slices' order
    expect(thin.map((a) => a.label)).toEqual([...thin.map((a) => a.label)].sort((a, b) => a - b))
  })
})
