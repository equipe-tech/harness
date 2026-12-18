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
  '--disorder',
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

const roots = {
  reference: path(referenceRoot),
  candidate: path(single('--candidate') ?? resolve(import.meta.dir, '../../..')),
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
const disorder = count('--disorder', 0)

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

const compareHistory = (
  history: History,
  implementations: Pair<Implementation>,
  helpers: ReferenceHelpers,
  inputs: Inputs,
) => {
  const started = performance.now()
  const points = evaluationPoints(history.events, sampling, history.marks)

  process.stderr.write(
    `Comparing ${history.threadId} from ${history.database}: ${history.events.length} events, ${points.length} points\n`,
  )

  const session: Session = {
    implementations,
    history,
    toolSet: inputs.toolSet(history.source, history.delegates),
    configurations,
    imageRequestByteLimit: inputs.imageRequestByteLimit,
    coverage: makeCoverage(helpers),
    differences: makeDifferenceLog<Site>(shown),
  }

  points.slice(0, warmup).forEach((point, ordinal) => evaluatePoint(session, point, ordinal, false))

  const samples: Samples = new Map()
  let last: Samples | undefined

  points.forEach((point, ordinal) => {
    last = evaluatePoint(session, point, ordinal, true)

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
    coverage: session.coverage.summary(),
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

const main = async () => {
  const started = performance.now()

  const [reference, candidate, helpers, inputs] = await Promise.all([
    loadImplementation(roots.reference),
    loadImplementation(roots.candidate),
    loadReferenceHelpers(roots.reference),
    loadInputs(roots.candidate),
  ])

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

    const { line, samples } = compareHistory(history, { reference, candidate }, helpers, inputs)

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
      ...totals,
    },
    coverage: mergeCoverage(coverages),
    timings: summarizeSamples(overall),
    elapsedMs: rounded(performance.now() - started),
  })

  process.exitCode = totals.differences > 0 ? 1 : 0
}

await main()
