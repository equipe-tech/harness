import { eventWriter } from '@harness/agent-loop/event-writer'
import { notificationId } from '@harness/agent-loop/request-waits'
import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { projectPendingQuestion, projectThreadRun } from '@harness/agent-loop/thread-status'
import {
  deliverySettlement,
  lifecycleEvent,
  receiptEvent,
  requestedEvent,
} from '@harness/agent-loop/thread-store'
import type { CaptainWork, CaptainWorkTarget } from '@harness/contracts/captain'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import { StoredThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { threadSummaryTitle } from '@harness/contracts/workspace-sync'
import { Effect, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import { onFindError, onUpdateError } from './thread-catalog-error.ts'
import { firstAcceptedInput } from './thread-organization.ts'

const savedFacts = (sql: SqlClient.SqlClient, id: ThreadId) => {
  const fields = sql`sequence, recorded_at AS recordedAt, payload AS data`

  return SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({
      sequence: ThreadSequence,
      recordedAt: Schema.NullOr(Schema.Natural),
      data: Schema.fromJsonString(StoredThreadEventData),
    }),
    execute: () => sql`
      SELECT ${fields} FROM thread_events INDEXED BY thread_events_lifecycle
      WHERE thread_id = ${id} AND ${lifecycleEvent(sql)} AND json_valid(payload)
      UNION ALL
      SELECT ${fields} FROM thread_events INDEXED BY thread_events_input_receipt
      WHERE thread_id = ${id} AND ${receiptEvent(sql)} AND json_extract(payload, '$._tag') = 'InputQueued'
      UNION ALL
      SELECT ${fields} FROM thread_events INDEXED BY thread_events_requests
      WHERE thread_id = ${id} AND ${requestedEvent(sql)}
      UNION ALL
      SELECT ${fields} FROM thread_events INDEXED BY thread_events_delivery_settled_case
      WHERE thread_id = ${id} AND ${deliverySettlement(sql)}
      ORDER BY sequence
    `,
  })(undefined).pipe(
    Effect.map((rows): ReadonlyArray<ThreadEvent> =>
      rows.map(({ sequence, recordedAt, data }) => ({ sequence, recordedAt, ...data })),
    ),
  )
}

const inputFacts = (events: ReadonlyArray<ThreadEvent>) => {
  const queued = new Map<InputId, Extract<ThreadEvent, { _tag: 'InputQueued' }>>()
  const requests = new Map<InputId, Extract<ThreadEvent, { _tag: 'ThreadRequested' }>>()
  const closed = new Set<InputId>()
  const skipped = new Set<InputId>()

  for (const event of events) {
    switch (event._tag) {
      case 'InputQueued':
        queued.set(event.inputId, event)

        break
      case 'InputAccepted':
      case 'InputWithdrawn':
        queued.delete(event.inputId)

        break
      case 'ThreadRequested':
        requests.set(event.request, event)

        break
      case 'ThreadRequestClosed':
        closed.add(event.request)

        break
      case 'ThreadNotificationSkipped':
        if (event.captainDiscarded) {
          skipped.add(event.request)
        }

        break
      default:
        break
    }
  }

  return { queued, requests, closed, skipped }
}

const hasTable = (sql: SqlClient.SqlClient, name: string) =>
  sql`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ${name}`.pipe(
    Effect.map((rows) => rows.length > 0),
  )

const watchWork = (sql: SqlClient.SqlClient, id: ThreadId) =>
  sql<{ readonly id: number; readonly name: string; readonly state: 'Ended' | 'Open' }>`
    SELECT id, name, CASE WHEN json_type(watch, '$.outcome') IS NULL THEN 'Open' ELSE 'Ended' END AS state
    FROM background_waits WHERE thread_id = ${id} AND watch IS NOT NULL ORDER BY id
  `.pipe(Effect.map((rows) => rows.map((watch) => ({ _tag: 'Watch' as const, ...watch }))))

const targetTitle = (sql: SqlClient.SqlClient, target: ThreadId, requested: string | undefined) =>
  sql<{ readonly title: string | null }>`
    SELECT COALESCE(title, ${requested || null}, (
      SELECT text FROM (${firstAcceptedInput(sql, sql`${target}`)})
    )) AS title FROM threads WHERE id = ${target}
  `.pipe(Effect.map(([row]) => threadSummaryTitle(row?.title ?? requested ?? null)))

const requestWork = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  { queued, requests, closed, skipped }: ReturnType<typeof inputFacts>,
) {
  const waits = (yield* hasTable(sql, 'request_waits'))
    ? yield* sql<{
        readonly request: InputId
      }>`SELECT request FROM request_waits WHERE thread_id = ${id}`
    : []

  const awaited = new Set(waits.map(({ request }) => request))
  const work: Array<CaptainWork> = []

  for (const { request, target, title } of requests.values()) {
    const answered = closed.has(request)

    if (!answered || awaited.has(request) || queued.has(notificationId(request))) {
      const state = answered ? 'Answered' : skipped.has(request) ? 'Cancelling' : 'Open'

      work.push({
        _tag: 'Request',
        request,
        target,
        title: yield* targetTitle(sql, target, title),
        state,
      })
    }
  }

  return work
})

const captainWork = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, id: ThreadId) {
  if (!(yield* hasTable(sql, 'thread_events'))) {
    return []
  }

  const events = yield* savedFacts(sql, id)
  const { runId, failure } = projectThreadRun(events)
  const work: Array<CaptainWork> = []

  if (runId !== undefined) {
    const state = failure ? 'Paused' : projectPendingQuestion(events, runId) ? 'Asking' : 'Running'

    work.push({ _tag: 'Run', runId, state })
  }

  const facts = inputFacts(events)

  for (const { inputId, text, origin, background } of facts.queued.values()) {
    if (origin?.kind !== 'Outcome' && background === undefined) {
      work.push({ _tag: 'Input', inputId, text })
    }
  }

  work.push(...(yield* requestWork(sql, id, facts)))

  if (yield* hasTable(sql, 'background_waits')) {
    work.push(...(yield* watchWork(sql, id)))
  }

  return work
})

export const ensureCaptainIdle = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
) {
  const appointed = yield* sql`SELECT 1 FROM threads WHERE id = ${id} AND captain = 'Appointed'`

  if (appointed.length > 0 && (yield* captainWork(sql, id)).length > 0) {
    return yield* new WorkspaceError({ reason: 'CaptainHasWork' })
  }
})

const requireCaptain = (sql: SqlClient.SqlClient, id: ThreadId) =>
  sql`SELECT 1 FROM threads WHERE id = ${id} AND captain IS NOT NULL`.pipe(
    Effect.filterOrFail(
      (rows) => rows.length > 0,
      () => new WorkspaceError({ reason: 'NotFound' }),
    ),
  )

const findWork = (work: ReadonlyArray<CaptainWork>, target: CaptainWorkTarget) =>
  work.find((item) => {
    switch (target._tag) {
      case 'Run':
        return item._tag === 'Run' && item.runId === target.runId
      case 'Input':
        return item._tag === 'Input' && item.inputId === target.inputId
      case 'Request':
        return item._tag === 'Request' && item.request === target.request
      case 'Watch':
        return item._tag === 'Watch' && item.id === target.id
    }

    return false
  })

const changedSince = (item: CaptainWork, target: CaptainWorkTarget) => {
  if (item._tag === 'Request' && target._tag === 'Request') {
    return (item.state === 'Answered') !== (target.state === 'Answered')
  }

  return item._tag === 'Watch' && target._tag === 'Watch' && item.state !== target.state
}

const discardOutcome = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  target: Extract<CaptainWork, { _tag: 'Request' }>,
) {
  const write = eventWriter(sql)
  const inputId = notificationId(target.request)
  const { queued, skipped } = inputFacts(yield* savedFacts(sql, id))

  if (queued.has(inputId)) {
    yield* write(id, { _tag: 'InputWithdrawn', inputId })
  }

  if (!skipped.has(target.request)) {
    yield* write(id, {
      _tag: 'ThreadNotificationSkipped',
      request: target.request,
      captainDiscarded: true,
    })
  }
})

const workError = (error: unknown) =>
  error instanceof WorkspaceError ? error : onUpdateError(error)

export const storedCaptainWork = (sql: SqlClient.SqlClient, filename: string) => ({
  ensureIdle: (id: ThreadId) =>
    sql.withTransaction(ensureCaptainIdle(sql, id)).pipe(Effect.mapError(workError)),
  get: (id: ThreadId) =>
    Effect.flatMap(SqlClient.SqlClient, (reader) =>
      reader.withTransaction(Effect.andThen(requireCaptain(reader, id), captainWork(reader, id))),
    ).pipe(
      Effect.provide(threadDatabaseReader(filename)),
      Effect.mapError((error) => (error instanceof WorkspaceError ? error : onFindError(error))),
    ),
  end: (id: ThreadId, target: CaptainWorkTarget) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireCaptain(sql, id)

          const item = findWork(yield* captainWork(sql, id), target)

          if (item && changedSince(item, target)) {
            return undefined
          }

          if (item?._tag === 'Request') {
            yield* discardOutcome(sql, id, item)
          }

          return item
        }),
      )
      .pipe(Effect.mapError(workError)),
})
