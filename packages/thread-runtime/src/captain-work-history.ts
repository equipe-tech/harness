import { outcomeRequestId } from '@harness/agent-loop/request-waits'
import { projectThreadRun, runLifecycleTags } from '@harness/agent-loop/thread-status'
import {
  deliverySettlement,
  lifecycleEvent,
  receiptEvent,
  requestedEvent,
} from '@harness/agent-loop/thread-store'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { StoredThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, HashMap, HashSet, Option, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

const fields = (sql: SqlClient.SqlClient) =>
  sql`sequence, recorded_at AS recordedAt, payload AS data`

const savedLifecycle = (sql: SqlClient.SqlClient) =>
  sql`${lifecycleEvent(sql)} AND json_valid(payload)`

const factRows = (sql: SqlClient.SqlClient, id: ThreadId, after: number) => sql`
  SELECT ${fields(sql)} FROM thread_events INDEXED BY thread_events_lifecycle
  WHERE thread_id = ${id} AND sequence > ${after} AND ${savedLifecycle(sql)}
  UNION ALL
  SELECT ${fields(sql)} FROM thread_events INDEXED BY thread_events_input_receipt
  WHERE thread_id = ${id} AND sequence > ${after} AND ${receiptEvent(sql)} AND json_extract(payload, '$._tag') = 'InputQueued'
  UNION ALL
  SELECT ${fields(sql)} FROM thread_events INDEXED BY thread_events_requests
  WHERE thread_id = ${id} AND sequence > ${after} AND ${requestedEvent(sql)}
  UNION ALL
  SELECT ${fields(sql)} FROM thread_events INDEXED BY thread_events_delivery_settled_case
  WHERE thread_id = ${id} AND sequence > ${after} AND ${deliverySettlement(sql)}
  ORDER BY sequence
`

const savedFacts = (sql: SqlClient.SqlClient, id: ThreadId, after = 0) =>
  SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({
      sequence: ThreadSequence,
      recordedAt: Schema.NullOr(Schema.Natural),
      data: Schema.fromJsonString(StoredThreadEventData),
    }),
    execute: () => factRows(sql, id, after),
  })(undefined).pipe(
    Effect.map((rows): ReadonlyArray<ThreadEvent> =>
      rows.map(({ sequence, recordedAt, data }) => ({ sequence, recordedAt, ...data })),
    ),
  )

type Queued = Pick<Extract<ThreadEvent, { _tag: 'InputQueued' }>, 'inputId' | 'text'> & {
  readonly order: number
  readonly visible: boolean
  readonly outcome: InputId | undefined
}

type Request = Pick<
  Extract<ThreadEvent, { _tag: 'ThreadRequested' }>,
  'request' | 'target' | 'title'
> & {
  readonly order: number
}

const empty = {
  queued: HashMap.empty<InputId, Queued>(),
  requests: HashMap.empty<InputId, Request>(),
  open: HashSet.empty<InputId>(),
  closed: HashSet.empty<InputId>(),
  skipped: HashSet.empty<InputId>(),
  questions: HashSet.empty<RunId>(),
  run: projectThreadRun([]),
}

type Facts = typeof empty

const lifecycle = new Set<string>(runLifecycleTags)

const queue = (facts: Facts, event: Extract<ThreadEvent, { _tag: 'InputQueued' }>) => {
  const { inputId, text, sequence, origin, background } = event
  const prior = HashMap.get(facts.queued, inputId)

  facts.queued = HashMap.set(facts.queued, inputId, {
    inputId,
    text,
    order: Option.match(prior, { onNone: () => sequence, onSome: ({ order }) => order }),
    visible: origin?.kind !== 'Outcome' && background === undefined,
    outcome: outcomeRequestId(inputId),
  })
}

const request = (
  facts: Facts,
  { request: id, sequence, target, title }: Extract<ThreadEvent, { _tag: 'ThreadRequested' }>,
) => {
  const prior = HashMap.get(facts.requests, id)

  facts.requests = HashMap.set(facts.requests, id, {
    request: id,
    target,
    ...(title !== undefined && { title }),
    order: Option.match(prior, { onNone: () => sequence, onSome: ({ order }) => order }),
  })

  if (!HashSet.has(facts.closed, id)) {
    facts.open = HashSet.add(facts.open, id)
  }
}

const track = (facts: Facts, event: ThreadEvent) => {
  switch (event._tag) {
    case 'InputQueued':
      return queue(facts, event)
    case 'InputAccepted':
    case 'InputWithdrawn':
      facts.queued = HashMap.remove(facts.queued, event.inputId)

      return
    case 'ThreadRequested':
      return request(facts, event)
    case 'ThreadRequestClosed':
      facts.open = HashSet.remove(facts.open, event.request)
      facts.closed = HashSet.add(facts.closed, event.request)

      return
    case 'ThreadNotificationSkipped':
      if (event.captainDiscarded) {
        facts.skipped = HashSet.add(facts.skipped, event.request)
      }

      return
    case 'QuestionAsked':
      facts.questions = HashSet.add(facts.questions, event.runId)

      return
    case 'QuestionAnswered':
      facts.questions = HashSet.remove(facts.questions, event.runId)

      return
    default:
      return
  }
}

const extend = (previous: Facts, events: ReadonlyArray<ThreadEvent>) => {
  const facts = { ...previous }

  for (const event of events) {
    track(facts, event)
  }

  const last = events.findLast(({ _tag }) => lifecycle.has(_tag))

  if (last) {
    facts.run = projectThreadRun([last])
  }

  return facts
}

type Cursor = {
  readonly sequence: number
  readonly schema: number
  readonly revision: number
  readonly tracked: number
}

const cursor = (sql: SqlClient.SqlClient, id: ThreadId) => sql<Cursor>`
  SELECT COALESCE((SELECT MAX(sequence) FROM thread_events WHERE thread_id = ${id}), 0) AS sequence,
    (SELECT schema_version FROM pragma_schema_version) AS schema,
    COALESCE((SELECT revision FROM thread_history_revisions WHERE thread_id = ${id}), 0) AS revision,
    (SELECT COUNT(*) FROM sqlite_schema WHERE type = 'trigger' AND
      name IN ('history_revision_insert', 'history_revision_update', 'history_revision_delete')
    ) AS tracked
`

type Checkpoint = { readonly cursor: Cursor; readonly facts: Facts }

type Received = { readonly facts: Facts; readonly remember: () => void }

const byWriter = new WeakMap<SqlClient.SqlClient, Map<ThreadId, Checkpoint>>()
const retainedCaptains = 8

const checkpoints = (writer: SqlClient.SqlClient) => {
  const existing = byWriter.get(writer)

  if (existing) {
    return existing
  }

  const created = new Map<ThreadId, Checkpoint>()

  byWriter.set(writer, created)

  return created
}

const remember = (cache: Map<ThreadId, Checkpoint>, id: ThreadId, value: Checkpoint) => {
  cache.delete(id)

  cache.set(id, value)

  if (cache.size > retainedCaptains) {
    const oldest = cache.keys().next().value

    if (oldest !== undefined) {
      cache.delete(oldest)
    }
  }
}

const unchanged = (before: Cursor, now: Cursor) =>
  now.tracked === 3 &&
  before.tracked === now.tracked &&
  before.schema === now.schema &&
  before.revision === now.revision &&
  before.sequence <= now.sequence

const lookup = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  writer: SqlClient.SqlClient,
  id: ThreadId,
): Effect.fn.Return<Received, Effect.Error<ReturnType<typeof savedFacts>>> {
  const cache = checkpoints(writer)
  const previous = cache.get(id)
  const [now] = yield* cursor(sql, id)
  const prior = now && previous && unchanged(previous.cursor, now) ? previous : undefined

  const facts =
    prior && prior.cursor.sequence === now?.sequence
      ? prior.facts
      : extend(prior?.facts ?? empty, yield* savedFacts(sql, id, prior?.cursor.sequence))

  return {
    facts,
    remember: () => {
      if (now?.tracked === 3) {
        remember(cache, id, { cursor: now, facts })
      }
    },
  }
})

export const readCaptainFacts = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  writer: SqlClient.SqlClient,
  id: ThreadId,
) {
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_schema WHERE type = 'table'
      AND name IN ('thread_events', 'thread_history_revisions')
  `

  if (tables.length === 2) {
    return yield* lookup(sql, writer, id)
  }

  const facts =
    tables.length === 0 || tables[0]?.name !== 'thread_events'
      ? undefined
      : extend(empty, yield* savedFacts(sql, id, undefined))

  return { facts, remember: () => {} }
})
