import { BunFileSystem } from '@effect/platform-bun'
import { inheritedHistories } from '@harness/agent-loop/inherited-history'
import { ParentThreads } from '@harness/agent-loop/parent-threads'
import type { Inheritance, ParentStatus } from '@harness/agent-loop/parent-threads'
import { threadDatabaseReader, ThreadHistories } from '@harness/agent-loop/thread-database'
import { lifecycleEvent, readRunInputs, ThreadStoreError } from '@harness/agent-loop/thread-store'
import { RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Option } from 'effect'
import { SqlClient } from 'effect/sql'

import { onDemand } from './run-storage.ts'
import { findStoredThread } from './saved-thread.ts'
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

  const [question] = yield* sql<{ readonly tag: string }>`
    SELECT json_extract(payload, '$._tag') AS tag FROM thread_events
    WHERE thread_id = ${parent} AND ${lifecycleEvent(sql)}
      AND json_extract(payload, '$.runId') = ${runId}
      AND json_extract(payload, '$._tag') IN ('QuestionAsked', 'QuestionAnswered')
    ORDER BY sequence DESC LIMIT 1
  `

  return status(question?.tag === 'QuestionAsked' ? 'Waiting' : 'Running')
})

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

  return ParentThreads.of({
    history: inheritedHistories({
      read: (id) =>
        Effect.flatMap(Effect.mapError(histories, storeError), (saved) => saved.read(id)),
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
