import { BunFileSystem } from '@effect/platform-bun'
import { ReaderPriority, threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { projectThreadStatus } from '@harness/agent-loop/thread-status'
import { ThreadId } from '@harness/contracts/ids'
import { ThreadLifecycle } from '@harness/contracts/thread-lifecycle'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { makeThreadLifecycle } from '@harness/thread-runtime/thread-lifecycle'
import { threadRunIsLive } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import { decodeLifecycle, toEvent } from './workspace-snapshot.ts'
import { workspaceThreadRows } from './workspace-thread-rows.ts'
import type { ActiveEventRow } from './workspace-thread-rows.ts'
import { unavailable } from './workspace-unavailable.ts'

const decodeCandidate = Schema.decodeUnknownOption(
  Schema.Struct({
    id: ThreadId,
    lifecycle: Schema.fromJsonString(ThreadLifecycle),
    sequence: Schema.Natural,
  }),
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
    SELECT t.id, t.lifecycle, w.last_sequence AS sequence
    FROM threads t CROSS JOIN thread_workspace_state w ON w.thread_id = t.id
    WHERE t.lifecycle IS NOT NULL AND t.coordinator IS NULL AND t.archived_at IS NULL AND t.read_only = 0
      AND CASE WHEN json_valid(t.lifecycle) THEN json_extract(t.lifecycle, '$.state') = 'Snoozed' END
      AND w.settled_kind = 'Active'
      AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = t.id)
      AND NOT EXISTS (SELECT 1 FROM projects WHERE path = COALESCE(t.project, t.cwd) AND removed_at IS NOT NULL)
  `

  return rows.flatMap((row) => Option.toArray(decodeCandidate(row)))
})

const failedDuringSnooze = Effect.fnUntraced(function* ({ lifecycle, runEvents }: ActiveEventRow) {
  if (lifecycle?.state !== 'Snoozed') {
    return false
  }

  const events = (yield* decodeLifecycle(runEvents)).map(toEvent)
  const { alert } = projectThreadStatus(events, 0, false)

  if (alert?.kind !== 'Failed') {
    return false
  }

  if (alert.reason === 'RunInterrupted') {
    return true
  }

  const failure = events.findLast(({ sequence }) => sequence === alert.sequence)

  return (failure?.recordedAt ?? 0) > lifecycle.at
})

export const wakeInterrupted = (
  database: string,
): Effect.Effect<ReadonlyArray<ThreadId>, WorkspaceError> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const snoozes = yield* candidates(sql)

    const inactive = (id: ThreadId) =>
      threadRunIsLive(database, id).pipe(
        Effect.map((live) => !live),
        Effect.orElseSucceed(() => false),
      )

    const stopped = yield* Effect.filter(snoozes, ({ id }) => inactive(id), { concurrency: 4 })

    if (!stopped.length) {
      return []
    }

    const observed = new Map(stopped.map((row) => [row.id, row]))
    const threads = yield* workspaceThreadRows(sql)
    const { rows } = yield* threads.listByIds([...observed.keys()])
    const { change } = makeThreadLifecycle(database)
    const woken: Array<ThreadId> = []

    for (const row of rows) {
      const prior = observed.get(row.id)

      if (
        !prior ||
        prior.sequence !== row.lifecycleSequence ||
        prior.lifecycle.revision !== row.lifecycle?.revision ||
        !(yield* failedDuringSnooze(row).pipe(Effect.orElseSucceed(() => false))) ||
        !(yield* inactive(row.id))
      ) {
        continue
      }

      const woke = yield* change({
        id: row.id,
        revision: prior.lifecycle.revision,
        sequence: prior.sequence,
        change: { _tag: 'Wake' },
      }).pipe(Effect.isSuccess)

      if (woke) {
        woken.push(row.id)
      }
    }

    return woken
  }).pipe(
    Effect.scoped,
    Effect.provide(threadDatabaseReader(database)),
    Effect.provide(BunFileSystem.layer),
    Effect.provideService(ReaderPriority, 'Maintenance'),
    Effect.mapError(unavailable),
  )
