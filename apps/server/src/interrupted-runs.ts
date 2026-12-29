import {
  ReaderPriority,
  threadDatabaseReader,
  threadDatabaseWriter,
} from '@harness/agent-loop/thread-database'
import { projectThreadStatus } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Clock, Context, Duration, Effect, Layer, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import type { ThreadExecution } from './thread-execution.ts'
import { decodeLifecycle, toEvent } from './workspace-snapshot.ts'
import { workspaceThreadRows } from './workspace-thread-rows.ts'

const attemptLimit = 5
const resumableAge = Duration.toMillis('1 hour')

const readRecent = Effect.fnUntraced(function* (since: number) {
  const sql = yield* SqlClient.SqlClient

  const recent = SqlSchema.findAll({
    Request: Schema.Number,
    Result: Schema.Struct({ id: ThreadId }),
    execute: (time) => sql`
      SELECT t.id FROM threads t CROSS JOIN thread_workspace_state w ON w.thread_id = t.id
      WHERE w.settled_kind = 'Active' AND (t.coordinator IS NULL OR t.side_access IS NOT NULL)
        AND t.archived_at IS NULL AND t.read_only = 0
        AND (
          SELECT recorded_at FROM thread_events WHERE thread_id = t.id
          ORDER BY sequence DESC LIMIT 1
        ) >= ${time}
        AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = t.id)
        AND NOT EXISTS (
          SELECT 1 FROM projects WHERE path = COALESCE(t.project, t.cwd) AND removed_at IS NOT NULL
        )
      ORDER BY t.id
    `,
  })

  return (yield* recent(since)).map(({ id }) => id)
})

const readInterrupted = Effect.fnUntraced(function* (ids: ReadonlyArray<ThreadId>) {
  const { listByIds } = yield* workspaceThreadRows(yield* SqlClient.SqlClient)
  const { rows } = yield* listByIds(ids)

  const inputs = yield* Effect.forEach(rows, ({ id, runEvents }) =>
    decodeLifecycle(runEvents).pipe(
      Effect.map((saved) => {
        const events = saved.map(toEvent)

        const input = events.findLast(
          ({ _tag }) => _tag === 'InputAccepted' || _tag === 'QuestionAnswered',
        )

        return projectThreadStatus(events, 0, false).failure?.reason === 'RunInterrupted' && input
          ? [{ id, input: input.sequence }]
          : []
      }),
      Effect.catch((error) =>
        Effect.as(Effect.logWarning('Could not read an interrupted run.', { id, error }), []),
      ),
    ),
  )

  return inputs.flat()
})

export const makeInterruptedRuns = Effect.fnUntraced(function* (
  database: string,
  authority: Pick<ThreadAuthority, 'running'>,
) {
  const sql = Context.get(yield* Layer.build(threadDatabaseWriter(database)), SqlClient.SqlClient)

  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_run_resumes (
      thread_id TEXT PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      input_sequence INTEGER NOT NULL,
      attempts INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID
  `

  const claim = (id: ThreadId, input: number) =>
    Effect.map(
      sql`
        INSERT INTO thread_run_resumes (thread_id, input_sequence, attempts)
        VALUES (${id}, ${input}, 1)
        ON CONFLICT (thread_id) DO UPDATE SET
          attempts = CASE WHEN input_sequence = excluded.input_sequence THEN attempts + 1 ELSE 1 END,
          input_sequence = excluded.input_sequence
        WHERE input_sequence <> excluded.input_sequence OR attempts < ${attemptLimit}
        RETURNING thread_id
      `,
      (rows) => rows.length > 0,
    )

  const spend = (id: ThreadId, input: number) => sql`
    INSERT INTO thread_run_resumes (thread_id, input_sequence, attempts)
    VALUES (${id}, ${input}, ${attemptLimit})
    ON CONFLICT (thread_id) DO UPDATE SET
      attempts = excluded.attempts, input_sequence = excluded.input_sequence
  `

  const hold = Effect.suspend(() => readInterrupted([...authority.running])).pipe(
    Effect.flatMap(Effect.forEach(({ id, input }) => spend(id, input), { discard: true })),
    Effect.scoped,
    Effect.provide(threadDatabaseReader(database)),
    Effect.provideService(ReaderPriority, 'Command'),
    Effect.timeout('2 seconds'),
    Effect.catch((error) =>
      Effect.logWarning('Could not hold the active runs before the server stops.', { error }),
    ),
  )

  const resume = ({
    agentBusy,
    continueRun,
  }: Pick<ThreadExecution['Service'], 'agentBusy' | 'continueRun'>) =>
    Effect.gen(function* () {
      yield* Effect.provide(ThreadStore, ThreadStore.sqlite(database))

      const now = yield* Clock.currentTimeMillis
      const recent = yield* readRecent(now - resumableAge)

      for (const { id, input } of yield* readInterrupted(recent)) {
        if (!agentBusy(id) && (yield* claim(id, input))) {
          yield* Effect.logInfo('Continuing a run that the last server left open.', { id })

          yield* continueRun(id)
        }
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(threadDatabaseReader(database)),
      Effect.catch((error) =>
        Effect.logWarning('Could not continue the interrupted runs.', { error }),
      ),
    )

  return { hold, resume }
})
