import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { RunObserver } from '@harness/thread-runtime/run-observation'

import type { ModelTurn } from './agent-loop-workload.ts'

const loopMarks = [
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

const toolMarks = [
  'tool_start',
  'CellStarted',
  'nested_start',
  'nested_finished',
  'CellEnded',
  'tool_finished',
]

export type TurnRecord = {
  readonly wallMs: number
  readonly cpuMs: number
  readonly providerMs: number
  readonly requests: number
  readonly maxInputTokens: number
  readonly events: number
  readonly phases: ReadonlyArray<readonly [string, number]>
  readonly toolPhases: ReadonlyArray<readonly [string, number]>
}

const eventMark = (event: ThreadEvent, responses: number) => {
  switch (event._tag) {
    case 'ResponseEnded':
      return `response_${responses}`
    case 'ToolCallStarted':
      return event.nested ? 'nested_start' : 'tool_start'
    case 'ToolCallFinished':
      return event.nested ? 'nested_finished' : 'tool_finished'
    default:
      return event._tag
  }
}

export const makeTurnTimeline = () => {
  let marks = new Map<string, number>()
  let responses = 0
  let events = 0
  let compactions = 0
  let failures: Array<string> = []

  const mark = (name: string) => {
    if (!marks.has(name)) {
      marks.set(name, performance.now())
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

    if (event._tag === 'HistoryCompacted') {
      compactions += 1
    }

    if (event._tag === 'RunPaused' || (event._tag === 'RunEnded' && event.failure)) {
      failures.push(`${event._tag}: ${JSON.stringify(event)}`)
    }

    if (event._tag === 'ToolCallFinished' && event.outcome._tag !== 'Completed') {
      failures.push(`tool call ${event.toolCallId} ${JSON.stringify(event.outcome)}`)
    }

    mark(eventMark(event, responses))
  }

  const phases = (names: ReadonlyArray<string>) => {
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

  return {
    mark,
    observe,
    compactions: () => compactions,
    start: () => {
      marks = new Map()

      responses = 0

      events = 0

      failures = []
    },
    finish: (
      model: ModelTurn,
      measured: Pick<TurnRecord, 'wallMs' | 'cpuMs'>,
      codeMode: boolean,
    ) => {
      const missing = [...loopMarks, ...(codeMode ? toolMarks : [])].filter(
        (name) => !marks.has(name),
      )

      const problems = [
        ...failures,
        ...model.failures,
        ...(missing.length > 0 ? [`missing ${missing.join(', ')}`] : []),
        ...(model.requests === 2 ? [] : [`${model.requests} model requests instead of 2`]),
      ]

      const record: TurnRecord = {
        ...measured,
        providerMs: model.providerMs,
        requests: model.requests,
        maxInputTokens: model.maxInputTokens,
        events,
        phases: phases(loopMarks),
        toolPhases: codeMode ? phases(toolMarks) : [],
      }

      return { record, problems }
    },
  }
}

const round = (value: number, digits = 3) => Number(value.toFixed(digits))

const mean = (values: ReadonlyArray<number>) =>
  values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length

const percentile = (values: ReadonlyArray<number>, fraction: number) => {
  const sorted = values.toSorted((left, right) => left - right)

  return (
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))] ?? 0
  )
}

const phaseMeans = (
  records: ReadonlyArray<TurnRecord>,
  pick: (record: TurnRecord) => TurnRecord['phases'],
) => {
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

export const summarizeWindow = (records: ReadonlyArray<TurnRecord>) => {
  const of = (pick: (record: TurnRecord) => number) => records.map(pick)
  const wall = of(({ wallMs }) => wallMs)

  return {
    window: records.length,
    turn_ms: {
      mean: round(mean(wall)),
      p50: round(percentile(wall, 0.5)),
      p95: round(percentile(wall, 0.95)),
    },
    cpu_ms_per_turn: round(mean(of(({ cpuMs }) => cpuMs))),
    provider_ms_per_turn: round(mean(of(({ providerMs }) => providerMs))),
    model_requests_per_turn: round(mean(of(({ requests }) => requests))),
    max_input_tokens: Math.max(0, ...of(({ maxInputTokens }) => maxInputTokens)),
    events_per_turn: round(mean(of(({ events }) => events))),
    phases_ms: phaseMeans(records, ({ phases }) => phases),
    tool_phases_ms: phaseMeans(records, ({ toolPhases }) => toolPhases),
  }
}

export const firstTurn = (record: TurnRecord) => ({
  turn_ms: round(record.wallMs),
  cpu_ms: round(record.cpuMs),
  phases_ms: Object.fromEntries(record.phases.map(([name, ms]) => [name, round(ms)])),
})
