import { runInputs } from '@harness/agent-loop/run-authority'
import { taskContinuation } from '@harness/agent-loop/task-delegation'
import {
  ReaderPriority,
  threadDatabaseReader,
  threadDatabaseWriter,
} from '@harness/agent-loop/thread-database'
import { isQueuedInput } from '@harness/agent-loop/thread-projections'
import { projectThreadStatus } from '@harness/agent-loop/thread-status'
import {
  readInputReceiptEvents,
  readOpenTaskRuns,
  ThreadStore,
} from '@harness/agent-loop/thread-store'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { projectListing } from '@harness/thread-runtime/thread-runtime'
import { Clock, Context, Duration, Effect, Layer, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import { waitingForAgent } from './agent-delivery.ts'
import { savedEvents } from './thread-attempt.ts'
import type { ThreadExecution } from './thread-execution.ts'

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
        AND COALESCE(${projectListing(sql, sql`COALESCE(t.project, t.cwd)`)}, 1)
      ORDER BY t.id
    `,
  })

  return (yield* recent(since)).map(({ id }) => id)
})

const appointed = (database: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({ id: ThreadId, inputId: InputId }),
      execute: () => sql`
        SELECT t.id, t.origin_input AS inputId FROM threads t
        WHERE t.captain = 'Appointed' AND t.archived_at IS NULL AND t.read_only = 0
          AND COALESCE(${projectListing(sql, sql`COALESCE(t.project, t.cwd)`)}, 1)
          AND t.origin_input IS NOT NULL
      `,
    })(undefined),
  ).pipe(Effect.provide(threadDatabaseReader(database)))

const resumeAppointments = Effect.fnUntraced(function* (
  database: string,
  { agentBusy, continueRun }: Pick<ThreadExecution['Service'], 'agentBusy' | 'continueRun'>,
) {
  yield* Effect.forEach(
    yield* appointed(database),
    ({ id, inputId }) =>
      Effect.gen(function* () {
        const events = yield* readInputReceiptEvents(database, id, inputId)

        if (!agentBusy(id) && isQueuedInput(events, inputId)) {
          yield* continueRun(id)
        }
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning('Could not continue a captain appointment.', { id, error }),
        ),
      ),
    { discard: true },
  )
})

const latestInput = (events: ReadonlyArray<ThreadEvent>) =>
  events.findLast(({ _tag }) => _tag === 'InputAccepted' || _tag === 'QuestionAnswered')?.sequence

const startedByThread = (events: ReadonlyArray<ThreadEvent>, runId: RunId) =>
  runInputs(events, runId).every((input) => input?._tag === 'InputQueued' && input.origin)

const interruptedRun = (events: ReadonlyArray<ThreadEvent>) => {
  const { failure, runId } = projectThreadStatus(events, 0, false)
  const input = latestInput(events)

  return failure?.reason !== 'RunInterrupted' ||
    runId === undefined ||
    input === undefined ||
    startedByThread(events, runId)
    ? undefined
    : { runId, input }
}

export class RunHolds extends Context.Reference<{
  readonly held: (id: ThreadId) => Effect.Effect<boolean>
}>('@harness/server/RunHolds', {
  defaultValue: () => ({ held: () => Effect.succeed(false) }),
}) {}

export const makeInterruptedRuns = Effect.fnUntraced(function* (
  database: string,
  quitting: () => boolean,
) {
  const sql = Context.get(yield* Layer.build(threadDatabaseWriter(database)), SqlClient.SqlClient)

  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_run_resumes (
      thread_id TEXT PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      input_sequence INTEGER NOT NULL,
      attempts INTEGER NOT NULL,
      held INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID
  `

  const recentRuns = Effect.gen(function* () {
    yield* Effect.provide(ThreadStore, ThreadStore.sqlite(database))

    const now = yield* Clock.currentTimeMillis

    return yield* readRecent(now - resumableAge)
  }).pipe(Effect.scoped, Effect.provide(threadDatabaseReader(database)))

  const left = yield* recentRuns.pipe(
    Effect.catch((error) =>
      Effect.as(Effect.logWarning('Could not read the interrupted runs.', { error }), []),
    ),
  )

  const claim = (id: ThreadId, input: number) =>
    Effect.map(
      sql`
        INSERT INTO thread_run_resumes (thread_id, input_sequence, attempts, held)
        VALUES (${id}, ${input}, 1, 0)
        ON CONFLICT (thread_id) DO UPDATE SET
          attempts = CASE WHEN input_sequence = excluded.input_sequence THEN attempts + 1 ELSE 1 END,
          input_sequence = excluded.input_sequence,
          held = 0
        WHERE input_sequence <> excluded.input_sequence
          OR (held = 0 AND attempts < ${attemptLimit})
        RETURNING thread_id
      `,
      (rows) => rows.length > 0,
    )

  const holdRun = Effect.fnUntraced(function* (id: ThreadId) {
    const run = interruptedRun(yield* savedEvents(database, id))

    if (run) {
      yield* sql`
        INSERT INTO thread_run_resumes (thread_id, input_sequence, attempts, held)
        VALUES (${id}, ${run.input}, 0, 1)
        ON CONFLICT (thread_id) DO UPDATE SET
          input_sequence = excluded.input_sequence, held = 1
      `
    }
  })

  const hold = Effect.flatMap(recentRuns, Effect.forEach(holdRun, { discard: true })).pipe(
    Effect.provideService(ReaderPriority, 'Command'),
    Effect.timeout('5 seconds'),
    Effect.catch((error) =>
      Effect.logWarning('Could not hold the active runs before the server stops.', { error }),
    ),
  )

  yield* Effect.addFinalizer(() => (quitting() ? hold : Effect.void))

  const held = (id: ThreadId) =>
    Effect.gen(function* () {
      const [row] = yield* sql<{ readonly input: number }>`
        SELECT input_sequence AS input FROM thread_run_resumes WHERE thread_id = ${id} AND held = 1
      `

      return row !== undefined && latestInput(yield* savedEvents(database, id)) === row.input
    }).pipe(
      Effect.catch((error) =>
        Effect.as(Effect.logWarning('Could not read the hold of a run.', { id, error }), false),
      ),
    )

  const resumeRun = Effect.fnUntraced(function* (
    { agentBusy, continueRun }: Pick<ThreadExecution['Service'], 'agentBusy' | 'continueRun'>,
    id: ThreadId,
    delegates: boolean,
  ) {
    const events = yield* savedEvents(database, id)
    const run = interruptedRun(events)

    if (
      run === undefined ||
      agentBusy(id) ||
      waitingForAgent(events, { readyRun: run.runId }) ||
      (delegates && taskContinuation(events) === 'Ready') ||
      !(yield* claim(id, run.input))
    ) {
      return
    }

    yield* Effect.logInfo('Continuing a run that the last server left open.', { id })

    yield* continueRun(id)
  })

  const resume = (execution: Pick<ThreadExecution['Service'], 'agentBusy' | 'continueRun'>) =>
    Effect.gen(function* () {
      const delegating = new Set(
        (yield* readOpenTaskRuns(database)).map(({ threadId }) => threadId),
      )

      yield* Effect.forEach(
        left,
        (id) =>
          resumeRun(execution, id, delegating.has(id)).pipe(
            Effect.catch((error) =>
              Effect.logWarning('Could not continue an interrupted run.', { id, error }),
            ),
          ),
        { discard: true },
      )
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning('Could not continue the interrupted runs.', { error }),
      ),
    )

  const start = (execution: Parameters<typeof resume>[0]) =>
    Effect.andThen(
      resumeAppointments(database, execution).pipe(
        Effect.catch((error) =>
          Effect.logWarning('Could not read the captain appointments.', { error }),
        ),
      ),
      resume(execution),
    )

  return { held, resume: start }
})
