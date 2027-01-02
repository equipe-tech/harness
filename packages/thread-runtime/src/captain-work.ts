import { eventWriter } from '@harness/agent-loop/event-writer'
import { notificationId } from '@harness/agent-loop/request-waits'
import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import type { CaptainWork, CaptainWorkTarget } from '@harness/contracts/captain'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { threadSummaryTitle } from '@harness/contracts/workspace-sync'
import { Effect, HashMap, HashSet, Option } from 'effect'
import { SqlClient } from 'effect/sql'

import { readCaptainFacts } from './captain-work-history.ts'
import { onFindError, onUpdateError } from './thread-catalog-error.ts'
import { firstAcceptedInput } from './thread-organization.ts'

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

type Facts = NonNullable<Effect.Success<ReturnType<typeof readCaptainFacts>>['facts']>

const currentRequests = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  { queued, requests, open }: Facts,
) {
  const waits = (yield* hasTable(sql, 'request_waits'))
    ? yield* sql<{
        readonly request: InputId
      }>`SELECT request FROM request_waits WHERE thread_id = ${id}`
    : []

  const current = new Set(open)

  for (const { request } of waits) {
    current.add(request)
  }

  for (const { outcome } of HashMap.values(queued)) {
    if (outcome !== undefined) {
      current.add(outcome)
    }
  }

  return Array.from(current).flatMap((id) => Option.toArray(HashMap.get(requests, id)))
})

const requestWork = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  facts: Facts,
) {
  const current = (yield* currentRequests(sql, id, facts)).sort(
    (left, right) => left.order - right.order,
  )

  return yield* Effect.forEach(current, ({ request, target, title }) =>
    Effect.map(targetTitle(sql, target, title), (title): CaptainWork => ({
      _tag: 'Request',
      request,
      target,
      title,
      state: HashSet.has(facts.closed, request)
        ? 'Answered'
        : HashSet.has(facts.skipped, request)
          ? 'Cancelling'
          : 'Open',
    })),
  )
})

const captainWork = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  facts: Facts | undefined,
) {
  if (facts === undefined) {
    return []
  }

  const {
    run: { runId, failure },
    questions,
    queued,
  } = facts

  const work: Array<CaptainWork> = []

  if (runId !== undefined) {
    const state = failure ? 'Paused' : HashSet.has(questions, runId) ? 'Asking' : 'Running'

    work.push({ _tag: 'Run', runId, state })
  }

  const inputs = Array.from(HashMap.values(queued)).sort((left, right) => left.order - right.order)

  for (const { inputId, text, visible } of inputs) {
    if (visible) {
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

  if (appointed.length === 0) {
    return
  }

  const { facts } = yield* readCaptainFacts(sql, sql, id)

  if (facts === undefined) {
    return
  }

  const { run, queued } = facts

  if (
    run.runId !== undefined ||
    Array.from(HashMap.values(queued)).some(({ visible }) => visible) ||
    (yield* currentRequests(sql, id, facts)).length > 0 ||
    ((yield* hasTable(sql, 'background_waits')) && (yield* watchWork(sql, id)).length > 0)
  ) {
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
  { queued, skipped }: Facts,
) {
  const write = eventWriter(sql)
  const inputId = notificationId(target.request)

  if (HashMap.has(queued, inputId)) {
    yield* write(id, { _tag: 'InputWithdrawn', inputId })
  }

  if (!HashSet.has(skipped, target.request)) {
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
      reader
        .withTransaction(
          Effect.gen(function* () {
            yield* requireCaptain(reader, id)

            const { facts, remember } = yield* readCaptainFacts(reader, sql, id)
            const work = yield* captainWork(reader, id, facts)

            return { work, remember }
          }),
        )
        .pipe(
          Effect.map(({ work, remember }) => {
            remember()

            return work
          }),
        ),
    ).pipe(
      Effect.provide(threadDatabaseReader(filename)),
      Effect.mapError((error) => (error instanceof WorkspaceError ? error : onFindError(error))),
    ),
  end: (id: ThreadId, target: CaptainWorkTarget) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireCaptain(sql, id)

          const { facts } = yield* readCaptainFacts(sql, sql, id)
          const item = findWork(yield* captainWork(sql, id, facts), target)

          if (item && changedSince(item, target)) {
            return undefined
          }

          if (item?._tag === 'Request' && facts) {
            yield* discardOutcome(sql, id, item, facts)
          }

          return item
        }),
      )
      .pipe(Effect.mapError(workError)),
})
