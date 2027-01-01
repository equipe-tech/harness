import { eventWriter } from '@harness/agent-loop/event-writer'
import { runInputs } from '@harness/agent-loop/run-authority'
import { taskContinuation } from '@harness/agent-loop/task-delegation'
import {
  ReaderPriority,
  threadDatabaseReader,
  threadDatabaseWriter,
} from '@harness/agent-loop/thread-database'
import { projectThreadStatus } from '@harness/agent-loop/thread-status'
import { participantKey, readOpenTaskRuns, ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Clock, Context, Duration, Effect, Layer, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import { waitingForAgent } from './agent-delivery.ts'
import { savedEvents } from './thread-attempt.ts'
import type { ThreadExecution } from './thread-execution.ts'

const attemptLimit = 5
const resumableAge = Duration.toMillis('1 hour')

const withdrawOrphanedParticipantInputs = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const write = eventWriter(sql)

  const pending = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ threadId: ThreadId, inputId: Schema.fromJsonString(InputId) }),
    execute: () => sql`
      SELECT thread_id AS threadId, payload -> '$.inputId' AS inputId
      FROM thread_events queued INDEXED BY thread_events_conversation
      WHERE ${participantKey(sql)} IS NOT NULL
        AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'InputQueued'
          AND json_type(payload, '$.conversation') = 'text' END
        AND json_type(payload, '$.origin') IS NULL AND json_type(payload, '$.background') IS NULL
        AND json_type(payload, '$.continuation') IS NULL
        AND json_type(payload, '$.inputId') = 'text' AND json_extract(payload, '$.inputId') <> ''
        AND NOT EXISTS (
          SELECT 1 FROM thread_events later
          WHERE later.thread_id = queued.thread_id AND later.sequence > queued.sequence
            AND CASE WHEN json_valid(later.payload) THEN
              json_extract(later.payload, '$._tag') IN ('InputAccepted', 'InputWithdrawn')
              AND json_extract(later.payload, '$.inputId') = json_extract(queued.payload, '$.inputId')
            ELSE 1 END
        )
    `,
  })

  for (const { threadId, inputId } of yield* pending()) {
    yield* write(threadId, { _tag: 'InputWithdrawn', inputId })
  }
})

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

  yield* Effect.provide(ThreadStore, ThreadStore.sqlite(database)).pipe(Effect.scoped)

  const recentRuns = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis

    return yield* readRecent(now - resumableAge)
  }).pipe(Effect.scoped, Effect.provide(threadDatabaseReader(database)))

  const left = yield* recentRuns.pipe(
    Effect.catch((error) =>
      Effect.as(Effect.logWarning('Could not read the interrupted runs.', { error }), []),
    ),
  )

  yield* sql.withTransaction(withdrawOrphanedParticipantInputs(sql))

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

  return { held, resume }
})
