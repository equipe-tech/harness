import { Record, Schema } from 'effect'

import { mean, percentile, round } from '../agent-loop-turn-metrics.ts'

const Span = Schema.Tuple([Schema.Finite, Schema.Finite])

type Span = typeof Span.Type

const identity = { thread: Schema.String, turn: Schema.Int }

const Turn = Schema.Struct({
  ...identity,
  marks: Schema.Struct({
    submit: Schema.Finite,
    InputQueued: Schema.Finite,
    InputAccepted: Schema.Finite,
    request_1: Schema.Finite,
    tool_finished: Schema.Finite,
    request_2: Schema.Finite,
    returned: Schema.Finite,
  }),
})

const Plan = Schema.Struct({
  ...identity,
  request: Schema.Int,
  start: Schema.Finite,
  end: Schema.Finite,
  currentSpan: Span,
  refreshSpan: Schema.optionalKey(Span),
  measurementSpans: Schema.Array(Span),
  cutSpans: Schema.Array(Span),
  messagesSpan: Span,
})

const Attempt = Schema.Struct({
  thread: Schema.String,
  turn: Schema.optionalKey(Schema.Int),
  reply: Schema.optionalKey(Schema.Literals(['Committed', 'Rejected', 'Superseded'])),
  enqueued: Schema.Finite,
  joined: Schema.optionalKey(Schema.Finite),
  cancelledAt: Schema.optionalKey(Schema.Finite),
  failedAt: Schema.optionalKey(Schema.Finite),
})

const Trace = Schema.Struct({
  version: Schema.Literal(3),
  roster: Schema.Array(Schema.NonEmptyString),
  unit: Schema.Literal('ms'),
  periods: Schema.Array(
    Schema.Struct({
      phase: Schema.Literals(['cold', 'warm']),
      first: Schema.Int,
      count: Schema.Int,
    }),
  ),
  turns: Schema.Array(Turn),
  plans: Schema.Array(Plan),
  batches: Schema.Array(
    Schema.Struct({ queue: Schema.String, members: Schema.Array(Schema.Unknown) }),
  ),
})

const read = Schema.decodeUnknownSync(Schema.fromJsonString(Trace))
const attempts = Schema.decodeUnknownSync(Schema.Array(Attempt))

const committedWait = (item: typeof Attempt.Type): ReadonlyArray<Span> => {
  if (item.reply === 'Rejected' || item.reply === 'Superseded') {
    return []
  }

  if (!item.reply && (item.cancelledAt !== undefined || item.failedAt !== undefined)) {
    return []
  }

  if (item.reply !== 'Committed' || item.joined === undefined || item.cancelledAt !== undefined) {
    throw new Error('Incomplete append in selected turn')
  }

  return [[item.enqueued, item.joined]]
}

const covered = ([start, end]: Span, spans: ReadonlyArray<Span>) => {
  let cursor = start
  let total = 0

  for (const [left, right] of spans.toSorted(([a], [b]) => a - b)) {
    if (right < left) {
      throw new Error('Inverted interval')
    }

    total += Math.max(0, Math.min(end, right) - Math.max(cursor, left))

    cursor = Math.max(cursor, right)
  }

  return total
}

const key = ({ thread, turn }: { readonly thread: string; readonly turn?: number }) =>
  JSON.stringify([thread, turn])

const turnCosts = (
  { marks }: typeof Turn.Type,
  writes: ReadonlyArray<typeof Attempt.Type>,
  plans: ReadonlyArray<typeof Plan.Type>,
) => {
  const { submit, InputQueued, InputAccepted, request_1, tool_finished, request_2, returned } =
    marks

  const order = [submit, InputQueued, InputAccepted, request_1, tool_finished, request_2, returned]

  if (
    !Bun.deepEquals(
      order,
      order.toSorted((a, b) => a - b),
    )
  ) {
    throw new Error('Unexpected turn order')
  }

  const [plan] = plans
  const waits = writes.flatMap(committedWait)

  if (plans.length !== 1 || !plan || waits.length === 0) {
    throw new Error('Expected committed appends and one second request per turn')
  }

  const gap: Span = [tool_finished, request_2]
  const projection = [plan.currentSpan, ...(plan.refreshSpan ? [plan.refreshSpan] : [])]
  const context = [...projection, ...plan.measurementSpans, ...plan.cutSpans]
  const append = covered([submit, returned], waits)

  return {
    turn: returned - submit,
    queued: InputQueued - submit,
    accepted: InputAccepted - submit,
    first_request: request_1 - submit,
    append,
    outside_append: returned - submit - append,
    second_gap: request_2 - tool_finished,
    gap_plan: covered(gap, [[plan.start, plan.end]]),
    gap_projection: covered(gap, projection),
    gap_context: covered(gap, context),
    gap_messages: covered(gap, [plan.messagesSpan]),
    gap_append: covered(gap, waits),
    gap_other: request_2 - tool_finished - covered(gap, [...context, plan.messagesSpan, ...waits]),
  }
}

const summary = (values: ReadonlyArray<number>) => ({
  mean: round(mean(values), 5),
  p50: round(percentile(values, 0.5), 5),
  p95: round(percentile(values, 0.95), 5),
  p99: round(percentile(values, 0.99), 5),
})

export const turnCoverage = (text: string, window: number) => {
  const { roster, turns, plans, batches, periods } = read(text)
  const warm = periods.find(({ phase }) => phase === 'warm')

  if (!warm || !Number.isSafeInteger(window) || window <= 0 || window > warm.count) {
    throw new Error('Expected a positive window within the warm period')
  }

  const firstTurn = warm.first + warm.count - window

  const requests = Map.groupBy(
    plans.filter(({ request }) => request === 2),
    key,
  )

  const appends = batches.filter(({ queue }) => queue === 'Append')

  const writes = Map.groupBy(
    appends.flatMap(({ members }) => attempts(members)),
    key,
  )

  const threads = Map.groupBy(turns, ({ thread }) => thread)

  if (
    roster.length !== threads.size ||
    new Set(roster).size !== threads.size ||
    roster.some((id) => !threads.has(id))
  ) {
    throw new Error('Completed turns do not match the benchmark thread roster')
  }

  const costs = Array.from(threads.values()).flatMap((records) => {
    const selected = records.slice(-window)

    if (selected.length !== window || selected.some(({ turn }, i) => turn !== firstTurn + i)) {
      throw new Error('Missing or unordered turns in the selected window')
    }

    return selected.map((turn) =>
      turnCosts(turn, writes.get(key(turn)) ?? [], requests.get(key(turn)) ?? []),
    )
  })

  const [first] = costs

  if (!first) {
    throw new Error('No completed turns')
  }

  const ms = Record.map(first, (_, name) => summary(costs.map((row) => row[name])))

  return { threads: threads.size, window, turns: costs.length, ms }
}
