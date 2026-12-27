import { Array as Arr, Schema } from 'effect'

export const UsageScale = Schema.Literals(['Share', 'Amount'])

export type UsageScale = typeof UsageScale.Type

type Columns = ReadonlyArray<ReadonlyArray<number>>

export const columnTotal = (column: ReadonlyArray<number>) =>
  column.reduce((sum, value) => sum + value, 0)

const roundSteps = [1, 2, 2.5, 5, 10]

const divisions = 4

export const amountTicks = (peak: number, smallest: number): ReadonlyArray<number> => {
  if (peak <= 0) {
    return [0]
  }

  const least = Math.max(peak / (divisions + 1), smallest)
  const magnitude = 10 ** Math.floor(Math.log10(least))

  const labelled = (step: number) =>
    Math.abs(step / smallest - Math.round(step / smallest)) < 1e-6 && step >= least * (1 - 1e-9)

  const step = roundSteps.map((factor) => factor * magnitude).find(labelled) ?? 10 * magnitude

  return Arr.makeBy(Math.ceil(peak / step) + 1, (index) => index * step)
}

export const plotHeights = (columns: Columns, scale: UsageScale, top: number): Columns =>
  columns.map((column) => {
    const whole = scale === 'Share' ? columnTotal(column) : top

    return column.map((value) => (whole > 0 ? value / whole : 0))
  })

const barShare = 0.7
const widestBar = 40
const cornerRadius = 4
const segmentGap = 2

const barSpan = (index: number, slot: number, unit: number) => {
  const width = Math.max(1, Math.round(Math.min(slot * barShare, widestBar * unit)))
  const start = Math.round((index + 0.5) * slot - width / 2)

  return { start, end: start + width }
}

const bayer = Arr.makeBy(64, (index) => {
  const [x, y] = [index % 8, Math.floor(index / 8)]

  const rank = [4, 2, 1].reduce((sum, bit, order) => {
    const [right, down] = [(x & bit) > 0 ? 1 : 0, (y & bit) > 0 ? 1 : 0]

    return sum + (down === 0 ? right * 2 : 3 - right * 2) * 4 ** order
  }, 0)

  return (rank + 0.5) / 64
})

const cellAlpha = (near: number, column: number, row: number) =>
  near > (bayer[(row & 7) * 8 + (column & 7)] ?? 0) ? 0.95 : 0.3

const smoothAlpha = (near: number) => 0.45 + 0.5 * near

const shortestReach = 0.25

type Ink = readonly [red: number, green: number, blue: number]

export type UsageDrawing = {
  readonly heights: Columns
  readonly strengths: ReadonlyArray<number>
}

type UsageRaster = UsageDrawing & {
  readonly inks: ReadonlyArray<Ink>
  readonly dithered: boolean
  readonly unit: number
}

const cornerCut = (distance: number, radius: number) =>
  distance >= radius
    ? 0
    : Math.round(radius - Math.sqrt(radius ** 2 - (radius - distance - 0.5) ** 2))

const segments = (shares: ReadonlyArray<number>, height: number, gap: number) => {
  let level = 0

  return shares.map((share) => {
    const from = Math.round(level * height)

    level += share

    const base = from === 0 ? 0 : from + gap

    return share > 0
      ? { base, top: Math.min(height, Math.max(Math.round(level * height), base + 1)) }
      : undefined
  })
}

export const rasterPlot = (
  { heights, strengths, inks, dithered, unit }: UsageRaster,
  width: number,
  height: number,
) => {
  const pixels = new Uint8ClampedArray(width * height * 4)
  const gap = Math.max(1, Math.round(segmentGap * unit))

  for (const [slot, shares] of heights.entries()) {
    const { start, end } = barSpan(slot, width / heights.length, unit)
    const radius = Math.min(cornerRadius * unit, (end - start) / 2)

    for (const [band, segment] of segments(shares, height, gap).entries()) {
      const { base, top } = segment ?? { base: 0, top: 0 }
      const reach = Math.max(top - base, height * shortestReach)
      const ink = inks[band] ?? [0, 0, 0]
      const strength = (strengths[band] ?? 1) * 255

      for (let column = start; column < end; column += 1) {
        const cut =
          top - base > 2 * radius
            ? cornerCut(Math.min(column - start, end - 1 - column), radius)
            : 0

        for (let row = base + cut; row < top - cut; row += 1) {
          const near = 1 - (top - 1 - row) / reach
          const alpha = dithered ? cellAlpha(near, column, row) : smoothAlpha(near)

          pixels.set([...ink, alpha * strength], ((height - 1 - row) * width + column) * 4)
        }
      }
    }
  }

  return pixels
}
