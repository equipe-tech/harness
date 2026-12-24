import type { RunObserver } from '@harness/thread-runtime/run-observation'

import {
  eventMark,
  markPhases,
  mean,
  percentile,
  phaseMeans,
  round,
  toolMarks,
} from './agent-loop-turn-metrics.ts'
import type { Phases } from './agent-loop-turn-metrics.ts'
import type { ModelTurn } from './agent-loop-workload.ts'

const callMarks = [
  'request',
  'ResponseEnded',
  'tool_start',
  'tool_finished',
  'HistoryCompacted',
  'next_request',
]

const requiredMarks = ['ResponseEnded', 'tool_start', 'tool_finished']

type CallRecord = {
  readonly wallMs: number
  readonly cpuMs: number
  readonly providerMs: number
  readonly inputTokens: number
  readonly events: number
  readonly phases: Phases
  readonly toolPhases: Phases
}

type OpenCall = {
  readonly call: number
  readonly started: number
  readonly cpu: NodeJS.CpuUsage
  readonly marks: Map<string, number>
  events: number
}

const summarizeCalls = (records: ReadonlyArray<CallRecord>) => {
  const of = (pick: (record: CallRecord) => number) => records.map(pick)
  const wall = of(({ wallMs }) => wallMs)

  return {
    window: records.length,
    call_ms: {
      mean: round(mean(wall)),
      p50: round(percentile(wall, 0.5)),
      p95: round(percentile(wall, 0.95)),
    },
    cpu_ms_per_call: round(mean(of(({ cpuMs }) => cpuMs))),
    provider_ms_per_call: round(mean(of(({ providerMs }) => providerMs))),
    max_input_tokens: Math.max(0, ...of(({ inputTokens }) => inputTokens)),
    events_per_call: round(mean(of(({ events }) => events))),
    phases_ms: phaseMeans(records, ({ phases }) => phases),
    tool_phases_ms: phaseMeans(records, ({ toolPhases }) => toolPhases),
  }
}

export type CallCheckpoint = ReturnType<typeof summarizeCalls> & {
  readonly call: number
  readonly run_events: number
  readonly run_compactions: number
}

type CallTimelineOptions = {
  readonly calls: number
  readonly codeMode: boolean
  readonly window: number
  readonly checkpoints: ReadonlySet<number>
  readonly report: (checkpoint: CallCheckpoint) => void
}

const openCall = (call: number): OpenCall => {
  const started = performance.now()

  return {
    call,
    started,
    cpu: process.cpuUsage(),
    marks: new Map([['request', started]]),
    events: 0,
  }
}

export const makeCallTimeline = (options: CallTimelineOptions) => {
  let model: ModelTurn | undefined
  let open: OpenCall | undefined
  let records: Array<CallRecord> = []
  let runEvents = 0
  let runCompactions = 0
  let problems: Array<string> = []

  const required = new Set([...requiredMarks, ...(options.codeMode ? toolMarks : [])])

  const close = (current: OpenCall, ended: number, used: NodeJS.CpuUsage) => {
    current.marks.set('next_request', ended)

    const missing = [...required].filter((name) => !current.marks.has(name))

    if (missing.length > 0) {
      problems.push(`call ${current.call}: missing ${missing.join(', ')}`)
    }

    const record: CallRecord = {
      wallMs: ended - current.started,
      cpuMs: (used.user + used.system) / 1000,
      providerMs: model?.providerTimes[current.call - 1] ?? 0,
      inputTokens: model?.inputTokens[current.call - 1] ?? 0,
      events: current.events,
      phases: markPhases(current.marks, callMarks),
      toolPhases: options.codeMode ? markPhases(current.marks, toolMarks) : [],
    }

    records = [...records, record].slice(-options.window)

    if (options.checkpoints.has(current.call)) {
      options.report({
        call: current.call,
        ...summarizeCalls(records),
        run_events: runEvents,
        run_compactions: runCompactions,
      })
    }
  }

  const observe: RunObserver['Service'] = (output) => {
    if (output._tag !== 'EventAppended') {
      return
    }

    runEvents += 1

    if (output.event._tag === 'HistoryCompacted') {
      runCompactions += 1
    }

    if (open === undefined) {
      return
    }

    const name = eventMark(output.event)

    open.events += 1

    if (!open.marks.has(name)) {
      open.marks.set(name, performance.now())
    }
  }

  return {
    observe,
    failed: () => problems.length > 0,
    problems: () => problems,
    start: (turn: ModelTurn) => {
      model = turn

      open = undefined

      records = []

      runEvents = 0

      runCompactions = 0

      problems = []
    },
    request: (request: number, digestBodies: () => void) => {
      const ended = performance.now()

      if (open !== undefined) {
        const used = process.cpuUsage(open.cpu)

        digestBodies()

        close(open, ended, used)
      }

      open = request <= options.calls ? openCall(request) : undefined
    },
  }
}
