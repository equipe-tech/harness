import { Option, Schema } from 'effect'
import type { Markdown } from 'effect/ui/html'

import { flowRows } from './flow-layout.ts'
import type { FlowRow, FlowStep } from './flow-layout.ts'
import { plainText } from './markdown-text.ts'

const heading = {
  label: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(Schema.String),
}

export const figureIslands = {
  Chart: Schema.Struct({
    ...heading,
    type: Schema.Literals(['line', 'bar']),
    unit: Schema.optionalKey(Schema.String),
    goal: Schema.optionalKey(Schema.String),
  }),
  Flow: Schema.Struct(heading),
  Page: Schema.Struct({ ...heading, width: Schema.optionalKey(Schema.String) }),
}

export type FigureHeading = { readonly label?: string; readonly value?: string }

export const ChartData = Schema.Struct({
  type: Schema.Literals(['line', 'bar']),
  unit: Schema.String,
  goal: Schema.NullOr(Schema.Finite),
  labels: Schema.Array(Schema.String),
  series: Schema.Array(Schema.Struct({ name: Schema.String, values: Schema.Array(Schema.Finite) })),
})

export type ChartData = typeof ChartData.Type

export type Figure =
  | { readonly _tag: 'Chart'; readonly heading: FigureHeading; readonly chart: ChartData }
  | {
      readonly _tag: 'Flow'
      readonly heading: FigureHeading
      readonly rows: ReadonlyArray<FlowRow>
    }
  | {
      readonly _tag: 'Page'
      readonly heading: FigureHeading
      readonly html: string
      readonly width: number | null
    }

type Restore = (value: string) => string

type Attributes = Readonly<Record<string, string>>

const seriesLimit = 3

const pointLimit = 400

const pageWidths = { min: 240, max: 1600 }

const magnitudes = { min: 1e-12, max: 1e15 }

const drawableNumber = (value: number) => {
  const magnitude = Math.abs(value)

  return magnitude === 0 || (magnitude >= magnitudes.min && magnitude <= magnitudes.max)
    ? value
    : undefined
}

const finite = (text: string | undefined) => {
  const trimmed = text?.trim()

  return trimmed !== undefined && /^[+-]?(?:\d+\.?\d*|\.\d+)$/u.test(trimmed)
    ? drawableNumber(Number(trimmed))
    : undefined
}

const chartValues = (table: Markdown.Table, column: number, restore: Restore) => {
  const values = table.bodyRows.map(({ cells }) =>
    finite(restore(plainText(cells[column]?.content ?? []))),
  )

  return values.every((value) => value !== undefined) ? values : undefined
}

const chartSeries = (table: Markdown.Table, restore: Restore) => {
  const series = table.headerRow.cells.slice(1).map(({ content }, index) => ({
    name: restore(plainText(content)),
    values: chartValues(table, index + 1, restore) ?? [],
  }))

  return series.length > 0 && series.every(({ values }) => values.length === table.bodyRows.length)
    ? series
    : undefined
}

const drawable = ({ type, labels, series }: ChartData) =>
  labels.length <= pointLimit &&
  (type === 'line'
    ? labels.length > 1 && series.length <= seriesLimit
    : labels.length > 0 &&
      series.length === 1 &&
      series.every(({ values }) => values.every((value) => value >= 0)))

const chartGoal = ({ goal }: Attributes) => (goal === undefined ? null : finite(goal))

const chartLabels = ({ bodyRows }: Markdown.Table, restore: Restore) =>
  bodyRows.map(({ cells }) => restore(plainText(cells[0]?.content ?? [])))

const chartOf = (
  attributes: Attributes,
  blocks: ReadonlyArray<Markdown.Block>,
  restore: Restore,
): ChartData | undefined => {
  const [table, ...rest] = blocks

  if (table?._tag !== 'Table' || rest.length > 0) {
    return undefined
  }

  const series = chartSeries(table, restore)
  const goal = chartGoal(attributes)

  if (series === undefined || goal === undefined) {
    return undefined
  }

  const chart: ChartData = {
    type: attributes['type'] === 'bar' ? 'bar' : 'line',
    unit: attributes['unit'] ?? '',
    goal,
    labels: chartLabels(table, restore),
    series,
  }

  return drawable(chart) ? chart : undefined
}

const arrow = /\s*(?:->|→)\s*/u

const flowStep = (source: string, key: boolean): FlowStep => {
  const [, label, note] = /^(.*\S)\s*\(([^()]*)\)$/su.exec(source.trim()) ?? []

  return label === undefined || note === undefined
    ? { label: source.trim(), key }
    : { label, note, key }
}

const flowPath = (content: ReadonlyArray<Markdown.Inline>, restore: Restore) => {
  const steps = [{ text: '', key: false }]

  for (const inline of content) {
    const text = restore(plainText([inline]))
    const [first = '', ...rest] = inline._tag === 'Text' ? text.split(arrow) : [text]
    const current = steps.at(-1)

    if (current !== undefined) {
      current.text += first

      current.key ||= inline._tag === 'Strong'
    }

    steps.push(...rest.map((part) => ({ text: part, key: false })))
  }

  return steps.map(({ text, key }) => flowStep(text, key))
}

const flowOf = (blocks: ReadonlyArray<Markdown.Block>, restore: Restore) => {
  const [list, ...rest] = blocks

  if (list?._tag !== 'List' || rest.length > 0) {
    return undefined
  }

  const paths = list.items.map(({ blocks: [paragraph, ...more] }) =>
    paragraph?._tag === 'Paragraph' && more.length === 0
      ? flowPath(paragraph.content, restore)
      : [],
  )

  return paths.every((path) => path.every(({ label }) => label !== ''))
    ? flowRows(paths)
    : undefined
}

const pageOf = (blocks: ReadonlyArray<Markdown.Block>, restore: Restore) => {
  const [code, ...rest] = blocks

  return code?._tag === 'CodeBlock' &&
    rest.length === 0 &&
    Option.contains(code.language, 'html') &&
    code.value.trim() !== ''
    ? restore(code.value)
    : undefined
}

const pageWidth = (text: string | undefined) => {
  const width = finite(text)

  return width === undefined
    ? null
    : Math.round(Math.min(pageWidths.max, Math.max(pageWidths.min, width)))
}

const figureOf = (
  { name, attributes: encoded, blocks }: Markdown.Island,
  restore: Restore,
): Figure | undefined => {
  const attributes = Object.fromEntries(
    Object.entries(encoded).map(([key, value]) => [key, restore(value)]),
  )

  const { label, value } = attributes

  const shared = {
    heading: { ...(label && { label }), ...(value && { value }) },
  }

  switch (name) {
    case 'Chart': {
      const chart = chartOf(attributes, blocks, restore)

      return chart && { _tag: 'Chart', ...shared, chart }
    }
    case 'Flow': {
      const rows = flowOf(blocks, restore)

      return rows && { _tag: 'Flow', ...shared, rows }
    }
    case 'Page': {
      const html = pageOf(blocks, restore)

      return html === undefined
        ? undefined
        : { _tag: 'Page', ...shared, html, width: pageWidth(attributes['width']) }
    }
    default:
      return undefined
  }
}

export const withFigures = (document: Markdown.Document, restore: Restore) => {
  const figures: Array<Figure> = []

  const visit = (blocks: ReadonlyArray<Markdown.Block>): ReadonlyArray<Markdown.Block> =>
    blocks.flatMap((block): ReadonlyArray<Markdown.Block> => {
      if (block._tag === 'Blockquote') {
        return [{ ...block, blocks: visit(block.blocks) }]
      }

      if (block._tag !== 'Island') {
        return [block]
      }

      const figure = figureOf(block, restore)

      if (figure === undefined) {
        return visit(block.blocks)
      }

      const index = String(figures.push(figure) - 1)

      return [
        {
          _tag: 'Island',
          name: 'Figure',
          attributes: { index },
          blocks: figure._tag === 'Flow' ? [] : block.blocks,
        },
      ]
    })

  return { document: { blocks: visit(document.blocks) }, figures }
}
