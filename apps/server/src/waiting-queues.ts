import { ReaderPriority, threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { pendingInput } from '@harness/agent-loop/thread-projections'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import { receiptEvent } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { Clock, Duration, Effect, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import { savedEvents } from './thread-attempt.ts'
import type { ThreadExecution } from './thread-execution.ts'

const resumableAge = Duration.toMillis('1 hour')

const readRecentQueues = Effect.fnUntraced(function* (since: number) {
  const sql = yield* SqlClient.SqlClient

  const recent = SqlSchema.findAll({
    Request: Schema.Number,
    Result: Schema.Struct({ id: ThreadId }),
    execute: (time) => sql`
      SELECT t.id FROM threads t CROSS JOIN thread_workspace_state w ON w.thread_id = t.id
      WHERE w.settled_kind <> 'Active' AND w.last_activity_at >= ${time}
        AND (t.coordinator IS NULL OR t.side_access IS NOT NULL)
        AND t.archived_at IS NULL AND t.read_only = 0
        AND EXISTS (
          SELECT 1 FROM thread_events INDEXED BY thread_events_input_receipt
          WHERE thread_id = t.id AND ${receiptEvent(sql)}
            AND json_type(payload, '$.queue') = 'object'
        )
      ORDER BY t.id
    `,
  })

  return (yield* recent(since)).map(({ id }) => id)
})

export const resumeWaitingQueues = (
  database: string,
  { agentBusy, continueRun }: Pick<ThreadExecution['Service'], 'agentBusy' | 'continueRun'>,
) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis

    const threads = yield* readRecentQueues(now - resumableAge).pipe(
      Effect.provide(threadDatabaseReader(database)),
      Effect.provideService(ReaderPriority, 'Maintenance'),
    )

    yield* Effect.forEach(
      threads,
      Effect.fnUntraced(function* (id) {
        const events = yield* savedEvents(database, id)
        const waits = pendingInput(events).some(({ queue }) => queue !== undefined)

        if (waits && projectThreadRun(events).runId === undefined && !agentBusy(id)) {
          yield* continueRun(id)
        }
      }),
      { discard: true },
    )
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning('Could not start the queued messages that the last server left.', {
        error,
      }),
    ),
  )
