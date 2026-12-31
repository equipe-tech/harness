import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { RunObserver } from '@harness/thread-runtime/run-observation'
import { Number as Num } from 'effect'

import type { ModelTurn } from './agent-loop-workload.ts'
import { memoryBytes, memoryMetric } from './benchmark-memory.ts'

const admissionMarks = [
  'submit',
  'thread_locked',
  'thread_loaded',
  'runtime_ready',
  'run_tracked',
  'InputQueued',
]

const shortRunMarks = [
  'submit',
  'runtime_ready',
  'InputQueued',
  'InputAccepted',
  'request_1',
  'response_1',
  'tool_start',
  'tool_finished',
  'request_2',
  'response_2',
  'RunEnded',
  'returned',
]

const loopMarks = (calls: number) =>
  calls === 1
    ? shortRunMarks
    : [
        'submit',
        'runtime_ready',
        'InputQueued',
        'InputAccepted',
        'request_1',
        `request_${calls + 1}`,
        `response_${calls + 1}`,
        'RunEnded',
        'returned',
      ]

export const toolMarks = [
  'tool_start',
  'CellStarted',
  'nested_start',
  'nested_finished',
  'CellEnded',
  'tool_finished',
]

export type Phases = ReadonlyArray<readonly [string, number]>

const latencyMarks = (marks: ReadonlyMap<string, number>) => ({
  submit: marks.get('submit'),
  InputQueued: marks.get('InputQueued'),
  InputAccepted: marks.get('InputAccepted'),
  request_1: marks.get('request_1'),
  tool_finished: marks.get('tool_finished'),
  request_2: marks.get('request_2'),
})

export type TurnRecord = {
  readonly wallMs: number
  readonly cpuMs: number
  readonly providerMs: number
  readonly requests: number
  readonly maxInputTokens: number
  readonly events: number
  readonly marks: ReturnType<typeof latencyMarks>
  readonly phases: Phases
  readonly admissionPhases: Phases
  readonly toolPhases: Phases
}

export const eventMark = (event: ThreadEvent) => {
  switch (event._tag) {
    case 'ToolCallStarted':
      return event.nested ? 'nested_start' : 'tool_start'
    case 'ToolCallFinished':
      return event.nested ? 'nested_finished' : 'tool_finished'
    default:
      return event._tag
  }
}

export const markPhases = (
  marks: ReadonlyMap<string, number>,
  names: ReadonlyArray<string>,
): Phases => {
  const present = names
    .flatMap((name) => {
      const at = marks.get(name)

      return at === undefined ? [] : [[name, at] as const]
    })
    .toSorted((left, right) => left[1] - right[1])

  return present.slice(1).map(([name, at], index) => {
    const [previous = '', before = at] = present[index] ?? []

    return [`${previous}>${name}`, at - before] as const
  })
}

const eventFailure = (event: ThreadEvent) => {
  if (event._tag === 'RunPaused' || (event._tag === 'RunEnded' && event.failure)) {
    return `${event._tag}: ${JSON.stringify(event)}`
  }

  if (event._tag === 'ToolCallFinished' && event.outcome._tag !== 'Completed') {
    return `tool call ${event.toolCallId} ${JSON.stringify(event.outcome)}`
  }

  return undefined
}

export const makeTurnTimeline = (now = () => performance.now()) => {
  let marks = new Map<string, number>()
  let responses = 0
  let calls = 0
  let events = 0
  let compactions = 0
  let failures: Array<string> = []

  const mark = (name: string) => {
    if (!marks.has(name)) {
      marks.set(name, now())
    }
  }

  const observe: RunObserver['Service'] = (output) => {
    if (output._tag !== 'EventAppended') {
      return
    }

    const { event } = output

    events += 1

    if (event._tag === 'ResponseEnded') {
      responses += 1
    }

    if (event._tag === 'ToolCallStarted' && !event.nested) {
      calls += 1
    }

    if (event._tag === 'HistoryCompacted') {
      compactions += 1
    }

    const failure = eventFailure(event)

    if (failure !== undefined) {
      failures.push(`call ${calls}: ${failure}`)
    }

    mark(event._tag === 'ResponseEnded' ? `response_${responses}` : eventMark(event))
  }

  return {
    mark,
    observe,
    compactions: () => compactions,
    failed: () => failures.length > 0,
    start: () => {
      marks = new Map()

      responses = 0

      calls = 0

      events = 0

      failures = []
    },
    finish: (
      model: ModelTurn,
      measured: Pick<TurnRecord, 'wallMs' | 'cpuMs'>,
      workload: { readonly codeMode: boolean; readonly calls: number },
    ) => {
      const { codeMode, calls: expected } = workload

      const required = new Set([
        ...loopMarks(expected),
        ...admissionMarks,
        ...(codeMode ? toolMarks : []),
      ])

      const missing = [...required].filter((name) => !marks.has(name))

      const problems = [
        ...failures,
        ...model.failures,
        ...(missing.length > 0 ? [`missing ${missing.join(', ')}`] : []),
        ...(model.requests === expected + 1
          ? []
          : [`${model.requests} model requests instead of ${expected + 1}`]),
      ]

      const record: TurnRecord = {
        ...measured,
        providerMs: model.providerMs,
        requests: model.requests,
        maxInputTokens: model.maxInputTokens,
        events,
        marks: latencyMarks(marks),
        phases: markPhases(marks, loopMarks(expected)),
        admissionPhases: markPhases(marks, admissionMarks),
        toolPhases: codeMode && expected === 1 ? markPhases(marks, toolMarks) : [],
      }

      return { record, problems }
    },
  }
}

type SingleTurn = TurnRecord & { readonly commits: number }

export const makeTurnWindow = (size: number) => {
  const recent: Array<SingleTurn> = []
  let first: SingleTurn | undefined

  return {
    add: (record: TurnRecord, commits: number) => {
      const turn = { ...record, commits }

      first ??= turn

      recent.push(turn)

      if (recent.length > size) {
        recent.shift()
      }
    },
    snapshot: (resumed: boolean) => {
      const records = resumed && recent.length > 1 && recent[0] === first ? recent.slice(1) : recent
      const commits = Num.sumAll(records.map((turn) => turn.commits))

      return {
        ...summarizeWindow(records, commits),
        resume_first_turn: resumed && first ? firstTurn(first) : null,
      }
    },
  }
}

export const round = (value: number, digits = 3) => Number(value.toFixed(digits))

export const agentMemory = () => {
  const { heapUsed, rss, peakRss } = memoryBytes()

  return {
    memory_metric: memoryMetric,
    heap_used_mb: round(heapUsed / 1_048_576, 1),
    rss_mb: round(rss / 1_048_576, 1),
    process_peak_rss_mb: round(peakRss / 1_048_576, 1),
  }
}

export const mean = (values: ReadonlyArray<number>) =>
  values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length

const percentiles = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((left, right) => left - right)

  return (fraction: number) =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))] ?? 0
}

export const percentile = (values: ReadonlyArray<number>, fraction: number) =>
  percentiles(values)(fraction)

export const sampleSummary = (samples: ReadonlyArray<number>) => ({
  n: samples.length,
  p50: round(percentile(samples, 0.5)),
  p95: round(percentile(samples, 0.95)),
  p99: round(percentile(samples, 0.99)),
  max: round(percentile(samples, 1)),
})

export const distribution = (values: ReadonlyArray<number>, digits = 3) => {
  const at = percentiles(values)

  return {
    mean: round(mean(values), digits),
    p50: round(at(0.5), digits),
    p95: round(at(0.95), digits),
    p99: round(at(0.99), digits),
  }
}

export const phaseMeans = <R>(records: ReadonlyArray<R>, pick: (record: R) => Phases) => {
  const totals = new Map<string, number>()

  for (const record of records) {
    for (const [name, ms] of pick(record)) {
      totals.set(name, (totals.get(name) ?? 0) + ms)
    }
  }

  return Object.fromEntries(
    [...totals].map(([name, total]) => [name, round(total / records.length)]),
  )
}

const appendMetrics = (events: number, commits: number, turns: number) => ({
  committed_events: events,
  append_commits: commits,
  commits_per_turn: round(commits / turns),
  events_per_commit: round(events / commits),
})

export const summarizeWindow = (records: ReadonlyArray<TurnRecord>, commits: number) => {
  const of = (pick: (record: TurnRecord) => number) => records.map(pick)
  const events = Num.sumAll(of((record) => record.events))

  const latency = (from: keyof TurnRecord['marks'], to: keyof TurnRecord['marks']) =>
    distribution(
      of(({ marks }) => {
        const start = marks[from]
        const end = marks[to]

        if (start === undefined || end === undefined || end < start) {
          throw new Error(`Invalid turn interval: ${from}>${to}`)
        }

        return end - start
      }),
    )

  return {
    window: records.length,
    turn_ms: distribution(of(({ wallMs }) => wallMs)),
    latency_ms: {
      queued: latency('submit', 'InputQueued'),
      accepted: latency('submit', 'InputAccepted'),
      first_request: latency('submit', 'request_1'),
      ...(records.every(({ requests }) => requests === 2) && {
        second_gap: latency('tool_finished', 'request_2'),
      }),
    },
    cpu_ms_per_turn: round(mean(of(({ cpuMs }) => cpuMs))),
    provider_ms_per_turn: round(mean(of(({ providerMs }) => providerMs))),
    model_requests_per_turn: round(mean(of(({ requests }) => requests))),
    max_input_tokens: Math.max(0, ...of(({ maxInputTokens }) => maxInputTokens)),
    events_per_turn: round(events / records.length),
    ...appendMetrics(events, commits, records.length),
    phases_ms: phaseMeans(records, ({ phases }) => phases),
    admission_phases_ms: phaseMeans(records, ({ admissionPhases }) => admissionPhases),
    tool_phases_ms: phaseMeans(records, ({ toolPhases }) => toolPhases),
  }
}

const firstTurn = (record: SingleTurn) => ({
  turn_ms: round(record.wallMs),
  cpu_ms: round(record.cpuMs),
  ...appendMetrics(record.events, record.commits, 1),
  phases_ms: Object.fromEntries(record.phases.map(([name, ms]) => [name, round(ms)])),
  admission_phases_ms: phaseMeans([record], ({ admissionPhases }) => admissionPhases),
})
