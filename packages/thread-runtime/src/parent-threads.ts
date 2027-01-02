import { BunFileSystem } from '@effect/platform-bun'
import { inheritedHistories } from '@harness/agent-loop/inherited-history'
import { ParentThreads } from '@harness/agent-loop/parent-threads'
import type { Inheritance, ParentStatus } from '@harness/agent-loop/parent-threads'
import { threadDatabaseReader, ThreadHistories } from '@harness/agent-loop/thread-database'
import { readRewoundHistory } from '@harness/agent-loop/thread-rewinds'
import { lifecycleEvent, readRunInputs, ThreadStoreError } from '@harness/agent-loop/thread-store'
import { RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { Cache, Data, Effect, Option } from 'effect'
import { SqlClient } from 'effect/sql'

import { onDemand } from './run-storage.ts'
import { findStoredThread } from './saved-thread.ts'
import { waitsForAnswer } from './thread-completion.ts'
import { storedThreadSettings } from './thread-settings.ts'

const readLastRun = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { from, through }: Inheritance,
) {
  const [last] = yield* sql<{ readonly run: string | null }>`
    SELECT CASE WHEN json_valid(payload) THEN json_extract(payload, '$.runId') END AS run
    FROM thread_events
    WHERE thread_id = ${from} AND sequence <= ${through} AND ${lifecycleEvent(sql)}
    ORDER BY sequence DESC LIMIT 1
  `

  if (!last?.run) {
    return undefined
  }

  const runId = RunId.make(last.run)

  return { runId, events: yield* readRunInputs(sql, from, runId, through) }
})

const readStatus = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, parent: ThreadId) {
  const [latest] = yield* sql<{ readonly through: number }>`
    SELECT COALESCE(MAX(sequence), 0) AS through FROM thread_events WHERE thread_id = ${parent}
  `

  const { runId, failure, completedSequence } = yield* storedThreadSettings(sql).readRun(parent)

  const status = (name: ParentStatus['status']): ParentStatus => ({
    status: name,
    through: latest?.through ?? 0,
  })

  if (failure) {
    return status('Failed')
  }

  if (runId === undefined) {
    return status(completedSequence === undefined ? 'Idle' : 'Done')
  }

  return status((yield* waitsForAnswer(sql, parent, runId)) ? 'Waiting' : 'Running')
})

class RewoundHistory extends Data.Class<{
  readonly id: ThreadId
  readonly through: number
}> {}

const storeError = (cause: unknown) => new ThreadStoreError({ operation: 'read', cause })

export const parentThreads = Effect.fnUntraced(function* (filename: string) {
  const query = <A, E>(read: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
    Effect.flatMap(SqlClient.SqlClient, read).pipe(
      Effect.provide(threadDatabaseReader(filename)),
      Effect.mapError(storeError),
    )

  const histories = yield* onDemand(ThreadHistories, ThreadHistories.saved(filename)).pipe(
    Effect.provide(BunFileSystem.layer),
  )

  const rewound = yield* Cache.makeWith(
    ({ id, through }: RewoundHistory) => query((sql) => readRewoundHistory(sql, id, through)),
    {
      capacity: 4,
      timeToLive: (exit) => (exit._tag === 'Success' && exit.value ? '10 minutes' : 0),
    },
  )

  return ParentThreads.of({
    history: inheritedHistories({
      read: (id, through) =>
        Effect.flatMap(Cache.get(rewound, new RewoundHistory({ id, through })), (kept) =>
          kept === undefined
            ? Effect.flatMap(Effect.mapError(histories, storeError), (saved) => saved.read(id))
            : Effect.succeed(kept),
        ),
      linkOf: (id) =>
        query((sql) =>
          Effect.map(
            findStoredThread(sql)(id),
            Option.map(({ inherited }) => inherited),
          ),
        ),
    }),
    lastRun: (link) => query((sql) => readLastRun(sql, link)),
    status: (parent) => query((sql) => readStatus(sql, parent)),
  })
})
