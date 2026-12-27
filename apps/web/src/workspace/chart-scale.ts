import type { ChartData } from './figures.ts'

const axisHeight = 20

const topInset = 8

const endInset = 6

const labelGap = 90

const plotShare = 0.55

const steps = [1, 2, 2.5, 5, 10]

const tickStep = (range: number) => {
  const raw = range / 2
  const power = 10 ** Math.floor(Math.log10(raw))

  return (steps.find((step) => step * power >= raw) ?? 10) * power
}

const chartTicks = (values: ReadonlyArray<number>) => {
  const lowest = Math.min(0, ...values)
  const highest = Math.max(0, ...values)
  const step = tickStep(highest - lowest || 1)
  const first = Math.floor(lowest / step)
  const last = Math.max(first + 1, Math.ceil(highest / step))

  return Array.from({ length: last - first + 1 }, (_, index) =>
    Number(((first + index) * step).toPrecision(12)),
  )
}

export const chartScale = (
  { labels, series, goal, unit }: ChartData,
  { width, height }: { readonly width: number; readonly height: number },
) => {
  const ticks = chartTicks([
    ...series.flatMap(({ values }) => values),
    ...(goal === null ? [] : [goal]),
  ])

  const lowest = ticks[0] ?? 0
  const highest = ticks.at(-1) ?? 1
  const longest = Math.max(...ticks.map((tick) => tick.toLocaleString().length))
  const inset = Math.round((longest + (unit === '' ? 0 : unit.length + 1)) * 6.2) + 12
  const labeled = width - inset >= width * plotShare
  const left = labeled ? inset : endInset
  const bottom = height - axisHeight
  const span = Math.max(1, width - left - endInset)

  return {
    ticks,
    labeled,
    left,
    width,
    top: topInset,
    bottom,
    every: Math.ceil(labels.length / Math.max(2, Math.floor(width / labelGap))),
    x: (index: number) => left + (span * index) / Math.max(1, labels.length - 1),
    y: (value: number) =>
      topInset + (bottom - topInset) * (1 - (value - lowest) / (highest - lowest)),
  }
}
