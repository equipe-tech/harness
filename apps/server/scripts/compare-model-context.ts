import { homedir } from 'node:os'
import { resolve } from 'node:path'

import { makeCoverage, mergeCoverage } from './model-context-coverage.ts'
import { makeDifferenceLog } from './model-context-diff.ts'
import { disorderHistory } from './model-context-disorder.ts'
import { evaluatePoint } from './model-context-evaluation.ts'
import type { Configuration, Session, Site } from './model-context-evaluation.ts'
import {
  historyFeatures,
  loadHistory,
  selectTargets,
  snapshotTargets,
} from './model-context-histories.ts'
import type { History, HistoryTarget } from './model-context-histories.ts'
import { loadImplementation, loadReferenceHelpers } from './model-context-implementation.ts'
import type { Implementation, ReferenceHelpers } from './model-context-implementation.ts'
import { loadInputs } from './model-context-inputs.ts'
import type { Inputs } from './model-context-inputs.ts'
import { loadLineage, makeHistoryWalk } from './model-context-lineage.ts'
import { makeOperationSession } from './model-context-operation-evaluation.ts'
import { loadOperations, missingOperations } from './model-context-operations.ts'
import type { Operations } from './model-context-operations.ts'
import { evaluationPoints } from './model-context-points.ts'
import type { PointSampling } from './model-context-points.ts'
import { syntheticHistory, syntheticNames } from './model-context-synthetic.ts'
import { mergeSamples, summarizeSamples } from './model-context-timings.ts'
import type { Pair, Samples } from './model-context-timings.ts'

const repeatable = new Set(['--snapshot', '--thread', '--synthetic'])

const known = new Set([
  ...repeatable,
  '--reference',
  '--candidate',
  '--from',
  '--select',
  '--windows',
  '--points',
  '--state-points',
  '--compaction-points',
  '--warmup',
  '--show',
  '--values',
  '--disorder',
  '--reload-every',
  '--input-ids',
])

const parseFlags = (argv: ReadonlyArray<string>) => {
  const flags = new Map<string, Array<string>>()

  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index] ?? ''
    const value = argv[index + 1]

    if (!known.has(name)) {
      throw new Error(`Unknown argument ${name}. Use ${[...known].join(', ')}.`)
    }

    if (value === undefined || value.startsWith('--')) {
      throw new Error(`${name} needs a value`)
    }

    if (!repeatable.has(name) && flags.has(name)) {
      throw new Error(`${name} can appear once`)
    }

    flags.set(name, [...(flags.get(name) ?? []), value])
  }

  return flags
}

const flags = parseFlags(Bun.argv.slice(2))

const path = (value: string) =>
  resolve(value.startsWith('~/') ? `${homedir()}${value.slice(1)}` : value)

const single = (name: string) => flags.get(name)?.[0]

const count = (name: string, fallback: number) => {
  const text = single(name)
  const value = text === undefined ? fallback : text === 'all' ? Infinity : Number(text)

  if (!(value === Infinity || (Number.isSafeInteger(value) && value >= 0))) {
    throw new Error(`${name} needs a non-negative integer or all`)
  }

  return value
}

const referenceRoot = single('--reference')

if (referenceRoot === undefined) {
  throw new Error('--reference DIR is required')
}

const runnerRoot = resolve(import.meta.dir, '../../..')

const roots = {
  reference: path(referenceRoot),
  candidate: path(single('--candidate') ?? runnerRoot),
}

const windows = (single('--windows') ?? '272000,128000,64000').split(',').map(Number)

if (windows.some((window) => !Number.isSafeInteger(window) || window <= 0)) {
  throw new Error('--windows needs positive integers separated by commas')
}

const configurations: ReadonlyArray<Configuration> = windows.flatMap((window) => [
  { window, imageInput: false },
  { window, imageInput: true },
])

const sampling: PointSampling = {
  responses: count('--points', 60),
  states: count('--state-points', 40),
  compactions: count('--compaction-points', Infinity),
}

const warmup = count('--warmup', 2)
const shown = count('--show', 5)
const values = single('--values') ?? 'hide'

if (values !== 'show' && values !== 'hide') {
  throw new Error('--values must be show or hide')
}

const disorder = count('--disorder', 0)
const reloadEvery = count('--reload-every', 7)
const inputIds = count('--input-ids', 24)

if (!Number.isFinite(reloadEvery)) {
  throw new Error('--reload-every needs a non-negative integer')
}

const emit = <Line>(line: Line) => process.stdout.write(`${JSON.stringify(line)}\n`)

const rounded = (milliseconds: number) => Math.round(milliseconds)

const savedTargets = async (database: string | undefined) => {
  if (database === undefined) {
    return []
  }

  const named = (flags.get('--thread') ?? []).map((threadId): HistoryTarget => ({
    source: 'saved',
    database,
    threadId,
  }))

  if (single('--select') === undefined) {
    return named
  }

  const { selected, targets } = await selectTargets(database, count('--select', 0))

  emit({ database, selected })

  return [
    ...named,
    ...targets.filter(({ threadId }) => !named.some((target) => target.threadId === threadId)),
  ]
}

const pointKinds = (points: ReturnType<typeof evaluationPoints>) =>
  Object.fromEntries(
    Map.groupBy(points, ({ kind }) => kind)
      .entries()
      .map(([kind, members]) => [kind, members.length]),
  )

type Checkouts = {
  readonly implementations: Pair<Implementation>
  readonly operations: Pair<Operations>
  readonly lineage: Pair<Awaited<ReturnType<typeof loadLineage>>>
  readonly helpers: ReferenceHelpers
  readonly inputs: Inputs
}

const compareHistory = (history: History, checkouts: Checkouts) => {
  const { implementations, operations, lineage, helpers, inputs } = checkouts
  const started = performance.now()
  const points = evaluationPoints(history.events, sampling, history.marks)

  process.stderr.write(
    `Comparing ${history.threadId} from ${history.database}: ${history.events.length} events, ${points.length} points\n`,
  )

  const toolSet = inputs.toolSet(history.source, history.delegates)

  const session: Session = {
    implementations,
    history,
    toolSet,
    configurations,
    imageRequestByteLimit: inputs.imageRequestByteLimit,
    coverage: makeCoverage(helpers),
    differences: makeDifferenceLog<Site>(shown, values),
    operational: makeOperationSession(operations, helpers, inputIds, toolSet, history.threadId),
  }

  const warm = makeHistoryWalk(history.events, lineage, reloadEvery)

  points.slice(0, warmup).forEach((point, ordinal) => {
    const { stored } = warm(point, ordinal, new Map())

    evaluatePoint(session, point, ordinal, stored, false)
  })

  const walk = makeHistoryWalk(history.events, lineage, reloadEvery)
  const samples: Samples = new Map()
  let last: Samples | undefined

  points.forEach((point, ordinal) => {
    const followed: Samples = new Map()
    const { stored, step } = walk(point, ordinal, followed)

    session.operational.coverage.recordLineage(step)

    last = evaluatePoint(session, point, ordinal, stored, true)

    mergeSamples(last, followed)

    mergeSamples(samples, last)
  })

  const differences = session.differences.summary()

  const line = {
    history: { source: history.source, database: history.database, threadId: history.threadId },
    events: history.events.length,
    payloadCharacters: history.characters,
    model: history.modelId,
    delegates: history.delegates,
    tools: session.toolSet.tools.length,
    features: historyFeatures(history.events),
    points: { total: points.length, ...pointKinds(points) },
    evaluations: points.length * configurations.length,
    coverage: {
      ...session.coverage.summary(),
      operations: session.operational.coverage.summary(),
    },
    timings: summarizeSamples(samples, last),
    compared: differences.compared,
    differences: differences.differences,
    firstDifferences: differences.first,
    elapsedMs: rounded(performance.now() - started),
  }

  return { line, samples }
}

const syntheticTargets = (stored: number) => {
  const named = flags.get('--synthetic') ?? (stored === 0 ? ['all'] : [])

  return [...new Set(named.flatMap((name) => (name === 'all' ? syntheticNames : [name])))]
}

const pair = <A>([reference, candidate]: readonly [A, A]): Pair<A> => ({ reference, candidate })

const loadCheckouts = async (): Promise<Checkouts> => {
  const [implementations, operations, lineage, helpers, inputs] = await Promise.all([
    Promise.all([loadImplementation(roots.reference), loadImplementation(roots.candidate)]),
    Promise.all([loadOperations(roots.reference), loadOperations(roots.candidate)]),
    Promise.all([loadLineage(roots.reference), loadLineage(roots.candidate)]),
    loadReferenceHelpers(roots.reference),
    loadInputs(runnerRoot),
  ])

  return {
    implementations: pair(implementations),
    operations: pair(operations),
    lineage: pair(lineage),
    helpers,
    inputs,
  }
}

const skippedOperations = (operations: Pair<Operations>) =>
  missingOperations(operations).map(({ name, side }) => {
    const message = `${name} is missing from the ${side} checkout at ${roots[side]}, so its comparison is skipped`

    process.stderr.write(`${message}\n`)

    return message
  })

const main = async () => {
  const started = performance.now()

  const checkouts = await loadCheckouts()

  const { helpers, inputs } = checkouts
  const reference = checkouts.implementations.reference
  const skipped = skippedOperations(checkouts.operations)

  const snapshots = await Promise.all(
    (flags.get('--snapshot') ?? []).map((file) => snapshotTargets(path(file))),
  )

  const from = single('--from')

  const stored = [...snapshots.flat(), ...(await savedTargets(from && path(from)))]

  const targets = [
    ...stored.map((target) => async () => ({
      history: await loadHistory(target, inputs),
      generatedMs: undefined,
    })),
    ...syntheticTargets(stored.length).map((name) => async () => {
      const generated = performance.now()
      const history = syntheticHistory(name, reference, helpers, inputs)

      return { history, generatedMs: rounded(performance.now() - generated) }
    }),
  ]

  const overall: Samples = new Map()
  const coverages: Array<object> = []
  const totals = { histories: 0, events: 0, points: 0, evaluations: 0, compared: 0, differences: 0 }

  for (const target of targets) {
    const loaded = await target()

    const history = disorderHistory(loaded.history, disorder)
    const { generatedMs } = loaded

    const { line, samples } = compareHistory(history, checkouts)

    emit(generatedMs === undefined ? line : { ...line, generatedMs })

    mergeSamples(overall, samples)

    coverages.push(line.coverage)

    totals.histories += 1
    totals.events += line.events
    totals.points += line.points.total
    totals.evaluations += line.evaluations
    totals.compared += line.compared
    totals.differences += line.differences
  }

  emit({
    summary: {
      ...roots,
      windows,
      sampling: Object.fromEntries(
        Object.entries(sampling).map(([name, value]) => [
          name,
          Number.isFinite(value) ? value : 'all',
        ]),
      ),
      warmup,
      disorder,
      reloadEvery,
      inputIds: Number.isFinite(inputIds) ? inputIds : 'all',
      lineage: {
        reference: checkouts.lineage.reference !== undefined,
        candidate: checkouts.lineage.candidate !== undefined,
      },
      skipped,
      ...totals,
    },
    coverage: mergeCoverage(coverages),
    timings: summarizeSamples(overall),
    elapsedMs: rounded(performance.now() - started),
  })

  process.exitCode = totals.differences > 0 ? 1 : 0
}

await main()
