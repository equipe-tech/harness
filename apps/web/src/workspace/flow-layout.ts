import { Schema } from 'effect'

const FlowStep = Schema.Struct({
  label: Schema.String,
  note: Schema.optionalKey(Schema.String),
  key: Schema.Boolean,
})

export type FlowStep = typeof FlowStep.Type

const FlowCell = Schema.Struct({ ...FlowStep.fields, repeated: Schema.Boolean })

export type FlowCell = typeof FlowCell.Type

export const FlowRow = Schema.Struct({
  start: Schema.Number,
  branched: Schema.Boolean,
  cells: Schema.Array(FlowCell),
})

export type FlowRow = typeof FlowRow.Type

const columnLimit = 6

const stepLimit = 24

const branchRow = (
  last: FlowRow | undefined,
  [origin, ...rest]: ReadonlyArray<FlowStep>,
  fresh: ReadonlyArray<FlowCell>,
): FlowRow | 'Overflow' | undefined => {
  const offset = last?.cells.findIndex(({ label }) => label === origin?.label) ?? -1

  if (last === undefined || offset < 0 || rest.length === 0) {
    return undefined
  }

  const start = last.start + offset

  return start + rest.length > columnLimit
    ? 'Overflow'
    : { start, branched: true, cells: fresh.slice(1) }
}

export const flowRows = (
  paths: ReadonlyArray<ReadonlyArray<FlowStep>>,
): ReadonlyArray<FlowRow> | undefined => {
  if (
    paths.length === 0 ||
    paths.some((path) => path.length < 2 || path.length > columnLimit) ||
    paths.flat().length > stepLimit
  ) {
    return undefined
  }

  const placed = new Set<string>()
  const rows: Array<FlowRow> = []

  for (const path of paths) {
    const cells = path.map((step) => ({ ...step, repeated: placed.has(step.label) }))

    const branch = branchRow(rows.at(-1), path, cells)

    if (branch === 'Overflow') {
      return undefined
    }

    rows.push(branch ?? { start: 0, branched: false, cells })

    for (const { label } of path) {
      placed.add(label)
    }
  }

  return rows
}
