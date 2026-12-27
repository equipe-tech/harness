import type { ThreadEvent } from '@harness/contracts/thread-event'

type Span = [number, number]

type Plan = {
  thread: string
  turn: number
  runId: string
  request: number
  responseId?: string
  events: number
  start: number
  current?: number
  currentSpan?: Span
  planStart?: number
  planEnd?: number
  measurement?: number
  measurementSpans: Array<Span>
  cutSpans: Array<Span>
  refresh?: number
  refreshSpan?: Span
  messages?: number
  messagesSpan?: Span
  end?: number
}

type Period = {
  start: number
  stop: number
  first: number
  count: number
  phase: 'cold' | 'warm'
}

type Cell = {
  thread: string
  turn: number
  start: number
  end?: number
  pooled?: boolean
  begin?: number
  done?: number
  detached?: number
}

type Turn = {
  thread: string
  turn: number
  marks: Record<string, number>
  wallMs: number
  events: number
  provider: ReadonlyArray<number>
  inputTokens: ReadonlyArray<number>
}

type Provider = {
  thread: string
  turn: number
  request: number
  runId: string
  responseId: string
  start: number
  end: number
}

const now = () => performance.now()

export const makeTurnProbe = () => {
  const periods: Array<Period> = []
  const turns: Array<Turn> = []
  const events: Array<readonly [string, number, string, number | null, number]> = []
  const cells: Array<Cell> = []
  const plans: Array<Plan> = []
  const providers: Array<Provider> = []
  const active = new Map<string, { turn: number; requests: number }>()
  let planning: Plan | undefined

  const actor = (thread: string) => {
    const current = active.get(thread)

    if (!current) {
      throw new Error(`Missing active turn for ${thread}`)
    }

    return current
  }

  const observe = (thread: string, event: ThreadEvent) => {
    const observed = now()
    const name = event._tag + ('nested' in event && event.nested ? ':nested' : '')

    events.push([thread, event.sequence, name, event.recordedAt, observed])
  }

  const startTurn = (thread: string, turn: number) => {
    active.set(thread, { turn, requests: 0 })
  }

  const endTurn = (record: Turn) => {
    active.delete(record.thread)

    turns.push(record)
  }

  const period = (start: number, stop: number, first: number, count: number) => {
    periods.push({ start, stop, first, count, phase: periods.length === 0 ? 'cold' : 'warm' })
  }

  const window = (rows: ReadonlyArray<Turn>) => {
    const first = rows[0]
    const start = first?.marks.submit
    const stop = rows.at(-1)?.marks.returned

    if (first && start !== undefined && stop !== undefined) {
      period(start, stop, first.turn, rows.length)
    }
  }

  const snapshot = () => {
    if (periods.length === 0) {
      window(turns.slice(0, 1))

      window(turns.slice(1))
    }

    return { periods, turns, events, cells, plans, providers }
  }

  const cell = (thread: string): Cell => {
    const record: Cell = { thread, turn: actor(thread).turn, start: now() }

    cells.push(record)

    return record
  }

  const plan = (thread: string, runId: string, history: number): Plan => {
    const current = actor(thread)

    const record: Plan = {
      thread,
      runId,
      turn: current.turn,
      request: ++current.requests,
      events: history,
      measurementSpans: [],
      cutSpans: [],
      start: now(),
    }

    plans.push(record)

    return record
  }

  const project = <A>(record: Plan, name: 'current' | 'refresh' | 'messages', run: () => A) => {
    const start = now()
    const result = run()
    const end = now()

    record[name] = end - start
    record[`${name}Span`] = [start, end]

    return result
  }

  const compaction = <A>(record: Plan, run: () => A) => {
    planning = record

    record.planStart = now()

    try {
      return run()
    } finally {
      record.planEnd = now()

      planning = undefined
    }
  }

  const projection = <A>(name: 'measurementSpans' | 'cutSpans', run: () => A) => {
    const start = now()
    const result = run()
    const end = now()

    if (planning) {
      planning[name].push([start, end])

      if (name === 'measurementSpans') {
        planning.measurement = (planning.measurement ?? 0) + (end - start)
      }
    }

    return result
  }

  return {
    startTurn,
    endTurn,
    observe,
    period,
    snapshot,
    cell,
    plan,
    project,
    compaction,
    projection,
    turn: (thread: string) => active.get(thread)?.turn,
    provider: (record: Provider) => providers.push(record),
  }
}
