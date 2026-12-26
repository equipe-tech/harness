import { Record, Schema } from 'effect'

import { percentile, round } from '../agent-loop-turn-metrics.ts'
import { balancedBlocks } from './balanced-blocks.ts'
import type { Run } from './balanced-blocks.ts'
import { arms } from './thread-event-schema.ts'
import type { Arm } from './thread-event-schema.ts'
import { probes } from './trace-replay.ts'

const Measures = Schema.Record(
  Schema.String,
  Schema.Struct({ count: Schema.Natural, total_ms: Schema.Finite }),
)

const Phase = Schema.Struct({
  measures: Measures,
  inserts: Schema.NullOr(
    Schema.Struct({
      attempted: Schema.Natural,
      failed: Schema.Natural,
      skipped: Schema.Natural,
    }),
  ),
  wal_frames: Schema.NullOr(Schema.Number),
})

const Workload = Schema.StructWithRest(
  Schema.Struct({
    groups: Schema.Natural,
    events: Schema.Natural,
    writer_statements: Schema.Natural,
  }),
  [Schema.Record(Schema.String, Schema.Json)],
)

const Line = Schema.Struct({
  trace: Schema.String,
  arm: Schema.Literals(arms),
  block: Schema.Int,
  position: Schema.Int,
  settings: Schema.StructWithRest(Schema.Struct({ probe: Schema.Literals(probes) }), [
    Schema.Record(Schema.String, Schema.Json),
  ]),
  volume: Schema.Struct({ directory: Schema.NonEmptyString, device: Schema.NonEmptyString }),
  rollback: Schema.NullOr(
    Schema.Struct({
      groups: Schema.Natural,
      members: Schema.Natural,
      events: Schema.Natural,
      measures: Measures,
    }),
  ),
  engine: Schema.Json,
  pragmas: Schema.Json,
  workload: Schema.Struct({ cold: Workload, warm: Workload }),
  phases: Schema.Struct({ cold: Phase, warm: Phase }),
  equivalence: Schema.Struct({ divergent_tables: Schema.Array(Schema.String) }),
})

type Line = typeof Line.Type

const readLine = Schema.decodeUnknownSync(Schema.fromJsonString(Line))

type Weights = Readonly<Partial<{ [arm in Arm]: number }>>

const contrasts = {
  noise: { 'product-repeat': 1, product: -1 },
  hint_removal: { unhinted: 1, product: -1 },
  indexes_with_triggers: { unhinted: 1, 'no-indexes': -1 },
  indexes_without_triggers: { 'no-triggers': 1, neither: -1 },
  triggers_with_indexes: { unhinted: 1, 'no-triggers': -1 },
  triggers_without_indexes: { 'no-indexes': 1, neither: -1 },
  both: { unhinted: 1, neither: -1 },
  interaction: { unhinted: 1, 'no-indexes': -1, 'no-triggers': -1, neither: 1 },
} satisfies { [name: string]: Weights }

const median = (values: ReadonlyArray<number>) =>
  (percentile(values, 0.5) +
    percentile(
      values.map((value) => -value),
      0.5,
    ) *
      -1) /
  2

const runKey = ({ block, position, arm }: Run) => `${block}/${position}/${arm}`

const requireComplete = (lines: ReadonlyArray<Line>) => {
  const found = lines.map(runKey).toSorted()
  const expected = balancedBlocks().map(runKey).toSorted()

  if (!Bun.deepEquals(found, expected)) {
    throw new Error(`Expected the ${expected.length} planned runs once each, got ${found.length}`)
  }

  const identities = new Set(
    lines.map(({ trace, settings, engine, pragmas, workload, volume }) =>
      JSON.stringify({ trace, settings, engine, pragmas, workload, volume }),
    ),
  )

  if (identities.size !== 1) {
    throw new Error('The runs mix traces, settings, engines, pragmas or replay volumes')
  }
}

const compare = (lines: ReadonlyArray<Line>, value: (line: Line) => number) => {
  const blocks = Map.groupBy(lines, ({ block }) => block)

  const byArm = (arm: Arm) => lines.flatMap((line) => (line.arm === arm ? [value(line)] : []))

  const difference = (weights: Weights) => {
    const values = Array.from(blocks.values(), (block) =>
      block.reduce((sum, line) => sum + (weights[line.arm] ?? 0) * value(line), 0),
    )

    return {
      median: round(median(values), 4),
      min: round(Math.min(...values), 4),
      max: round(Math.max(...values), 4),
      blocks_above_zero: values.filter((block) => block > 0).length,
    }
  }

  return {
    arms: Object.fromEntries(arms.map((arm) => [arm, round(median(byArm(arm)), 4)])),
    contrasts: Object.fromEntries(
      Object.entries(contrasts).map(([name, weights]) => [name, difference(weights)]),
    ),
  }
}

const requireInsertWork = (line: Line, name: 'cold' | 'warm') => {
  const { events } = line.workload[name]
  const { inserts } = line.phases[name]

  if (
    (line.settings.probe === 'statements') !== (inserts !== null) ||
    (inserts &&
      (inserts.attempted + inserts.skipped !== events || inserts.failed > inserts.attempted))
  ) {
    throw new Error(`Invalid ${name} insert workload for ${runKey(line)}`)
  }

  return inserts
}

const requireSamples = (line: Line, name: 'cold' | 'warm', transactions: number) => {
  const { groups, writer_statements: statements } = line.workload[name]
  const { measures } = line.phases[name]
  const inserts = requireInsertWork(line, name)

  if (transactions < 1 || transactions > groups) {
    throw new Error(`Invalid ${name} transaction count for ${groups} groups`)
  }

  const expected = {
    append: groups,
    statement: statements,
    begin: transactions,
    encode: transactions,
    transaction: transactions,
    ...(inserts && { insert: inserts.attempted, commit: transactions }),
  }

  for (const [key, count] of Object.entries(expected)) {
    const actual = measures[key]?.count ?? 0

    if (actual !== count) {
      throw new Error(`Expected ${count} ${name} ${key} samples for ${runKey(line)}, got ${actual}`)
    }
  }
}

const totals = (lines: ReadonlyArray<Line>, pick: (line: Line) => typeof Measures.Type) => {
  const keys = new Set(lines.flatMap((line) => Object.keys(pick(line))))

  return Object.fromEntries(
    Array.from(keys, (key) => [key, compare(lines, (line) => pick(line)[key]?.total_ms ?? 0)]),
  )
}

const rollbackWork = ({ rollback }: Line) => {
  if (!rollback) {
    return null
  }

  const { groups, members, events, measures } = rollback
  const counts = Record.map(measures, ({ count }) => count)

  if ((counts.rollback_to ?? 0) !== members) {
    throw new Error('Incomplete rollback samples')
  }

  return { groups, members, events, counts }
}

const rollbackComparison = (lines: ReadonlyArray<Line>) => {
  const work = lines.map(rollbackWork)
  const [first] = work

  if (!work.every((row) => Bun.deepEquals(row, first))) {
    throw new Error('The runs mix rollback workloads')
  }

  return first
    ? { ...first, total_ms: totals(lines, (line) => line.rollback?.measures ?? {}) }
    : null
}

export const summarizeRuns = (text: string) => {
  const lines = text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => readLine(line))

  requireComplete(lines)

  const [first] = lines

  const phase = (name: 'cold' | 'warm') => {
    const transactions = first?.phases[name].measures.transaction?.count ?? 0

    for (const line of lines) {
      requireSamples(line, name, transactions)
    }

    const frames = lines.every((line) => line.phases[name].wal_frames !== null)
    const inserts = lines.map((line) => line.phases[name].inserts)

    if (!inserts.every((row) => Bun.deepEquals(row, inserts[0]))) {
      throw new Error('The runs mix insert workloads')
    }

    return {
      inserts: inserts[0],
      total_ms: totals(lines, (line) => line.phases[name].measures),
      wal_frames: frames ? compare(lines, (line) => line.phases[name].wal_frames ?? 0) : null,
    }
  }

  return {
    trace: first?.trace,
    settings: first?.settings,
    volume: first?.volume,
    rollback: rollbackComparison(lines),
    engine: first?.engine,
    pragmas: first?.pragmas,
    workload: first?.workload,
    divergent_tables: Object.fromEntries(
      arms.map((arm) => [
        arm,
        [
          ...new Set(
            lines
              .filter((line) => line.arm === arm)
              .flatMap((line) => line.equivalence.divergent_tables),
          ),
        ],
      ]),
    ),
    cold: phase('cold'),
    warm: phase('warm'),
  }
}
