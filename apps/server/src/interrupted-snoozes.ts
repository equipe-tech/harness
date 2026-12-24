import { BunFileSystem } from '@effect/platform-bun'
import { ReaderPriority, threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { projectThreadStatus } from '@harness/agent-loop/thread-status'
import { ThreadId } from '@harness/contracts/ids'
import { ThreadLifecycle } from '@harness/contracts/thread-lifecycle'
import { makeThreadLifecycle } from '@harness/thread-runtime/thread-lifecycle'
import { threadRunIsLive, withThreadLock } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import { decodeLifecycle, toEvent } from './workspace-snapshot.ts'
import { workspaceThreadRows } from './workspace-thread-rows.ts'
import type { ActiveEventRow } from './workspace-thread-rows.ts'

const decodeCandidate = Schema.decodeUnknownOption(
  Schema.Struct({ id: ThreadId, lifecycle: Schema.fromJsonString(ThreadLifecycle) }),
)

const candidates = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const ready = yield* sql`
    SELECT 1 FROM pragma_table_info('threads') WHERE name = 'lifecycle'
      AND EXISTS (SELECT 1 FROM sqlite_schema WHERE name = 'thread_workspace_state')
  `

  if (!ready.length) {
    return []
  }

  const rows = yield* sql`
    SELECT t.id, t.lifecycle
    FROM threads t CROSS JOIN thread_workspace_state w ON w.thread_id = t.id
    WHERE t.lifecycle IS NOT NULL AND t.coordinator IS NULL AND t.archived_at IS NULL AND t.read_only = 0
      AND CASE WHEN json_valid(t.lifecycle) THEN json_extract(t.lifecycle, '$.state') = 'Snoozed' END
      AND w.settled_kind = 'Active'
      AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = t.id)
      AND NOT EXISTS (SELECT 1 FROM projects WHERE path = COALESCE(t.project, t.cwd) AND removed_at IS NOT NULL)
  `

  return rows.flatMap((row) => Option.toArray(decodeCandidate(row))).map(({ id }) => id)
})

const failedDuringSnooze = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { id, lifecycle, runEvents }: ActiveEventRow,
) {
  if (lifecycle?.state !== 'Snoozed') {
    return false
  }

  const events = (yield* decodeLifecycle(runEvents)).map(toEvent)
  const { alert, runId } = projectThreadStatus(events, 0, false)

  if (alert?.kind !== 'Failed') {
    return false
  }

  if (alert.reason === 'RunInterrupted') {
    if (lifecycle.interruptedSequence === undefined || runId === undefined) {
      return true
    }

    const continued = yield* sql`
      SELECT 1 FROM thread_events
      WHERE thread_id = ${id} AND sequence > ${lifecycle.interruptedSequence}
        AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.runId') = ${runId} END
      LIMIT 1
    `

    return continued.length > 0
  }

  const failure = events.findLast(({ sequence }) => sequence === alert.sequence)

  return (failure?.recordedAt ?? 0) > lifecycle.at
})

export const wakeInterrupted = (database: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const snoozes = yield* candidates(sql)

    const inactive = (id: ThreadId) =>
      threadRunIsLive(database, id).pipe(
        Effect.map((live) => !live),
        Effect.orElseSucceed(() => false),
      )

    const stopped = yield* Effect.filter(snoozes, inactive, { concurrency: 4 })

    if (!stopped.length) {
      return []
    }

    const threads = yield* workspaceThreadRows(sql)
    const { change } = makeThreadLifecycle(database)
    const woken: Array<ThreadId> = []

    const interrupted = Effect.fnUntraced(function* (ids: ReadonlyArray<ThreadId>) {
      const { rows } = yield* threads.listByIds(ids)

      return yield* Effect.filter(rows, (row) =>
        failedDuringSnooze(sql, row).pipe(Effect.orElseSucceed(() => false)),
      )
    })

    const wake = Effect.fnUntraced(function* (id: ThreadId) {
      const [row] = (yield* inactive(id)) ? yield* interrupted([id]) : []

      if (!row?.lifecycle) {
        return false
      }

      yield* change({
        id,
        revision: row.lifecycle.revision,
        sequence: row.lifecycleSequence,
        change: { _tag: 'Wake' },
      })

      return true
    })

    for (const { id } of yield* interrupted(stopped)) {
      if (yield* withThreadLock(database, id, wake(id)).pipe(Effect.orElseSucceed(() => false))) {
        woken.push(id)
      }
    }

    return woken
  }).pipe(
    Effect.scoped,
    Effect.provide(threadDatabaseReader(database)),
    Effect.provide(BunFileSystem.layer),
    Effect.provideService(ReaderPriority, 'Maintenance'),
  )
