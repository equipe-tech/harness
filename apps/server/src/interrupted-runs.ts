import { pendingPrivateInput, queuedMessages, runInputs } from '@harness/agent-loop/run-authority'
import { taskContinuation } from '@harness/agent-loop/task-delegation'
import {
  invitationPrefix,
  isInvitationWait,
  onlyInvitationReplies,
  unreadBoardWake,
} from '@harness/agent-loop/thread-coordination'
import {
  ReaderPriority,
  threadDatabaseReader,
  threadDatabaseWriter,
} from '@harness/agent-loop/thread-database'
import {
  projectThreadStatus,
  runLifecycleTags,
  waitsForRun,
} from '@harness/agent-loop/thread-status'
import {
  readOpenTaskRuns,
  requestedEvent,
  ThreadStore,
  workspaceWaitSequences,
} from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Clock, Context, Duration, Effect, Layer, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import { waitingForAgent } from './agent-delivery.ts'
import { savedEvents } from './thread-attempt.ts'
import type { ThreadExecution } from './thread-execution.ts'

const attemptLimit = 5
const resumableAge = Duration.toMillis('1 hour')

const parkedInvitation = (sql: SqlClient.SqlClient) => sql`
  EXISTS (
    SELECT 1 FROM thread_events e WHERE e.thread_id = c.id
      AND e.sequence IN (${workspaceWaitSequences(sql, sql`c.id`, sql`0`, true)})
      AND json_type(e.payload, '$.item.arguments.request') = 'text'
      AND (json_extract(e.payload, '$.item.arguments.request') GLOB ${invitationPrefix + '*'}
        OR EXISTS (
          SELECT 1 FROM thread_events INDEXED BY thread_events_requests
          WHERE thread_id = c.id AND ${requestedEvent(sql)} AND json_type(payload, '$.invitation') IS NOT NULL
            AND json_extract(payload, '$.request') = json_extract(e.payload, '$.item.arguments.request')
        ))
  )
`

const readRecent = Effect.fnUntraced(function* (since: number, startup: boolean) {
  const sql = yield* SqlClient.SqlClient

  const recent = SqlSchema.findAll({
    Request: Schema.Number,
    Result: Schema.Struct({ id: ThreadId, recent: Schema.BooleanFromBit }),
    execute: (time) => sql`
      WITH candidates AS MATERIALIZED (
        SELECT t.id, COALESCE((
          SELECT recorded_at >= ${time} FROM thread_events WHERE thread_id = t.id
          ORDER BY sequence DESC LIMIT 1
        ), 0) AS recent
        FROM threads t CROSS JOIN thread_workspace_state w ON w.thread_id = t.id
        WHERE w.settled_kind = 'Active' AND (t.coordinator IS NULL OR t.side_access IS NOT NULL)
          AND t.archived_at IS NULL AND t.read_only = 0
          AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = t.id)
          AND NOT EXISTS (
            SELECT 1 FROM projects WHERE path = COALESCE(t.project, t.cwd) AND removed_at IS NOT NULL
          )
      )
      SELECT id, recent FROM candidates c
      WHERE recent ${startup ? sql`OR ${parkedInvitation(sql)}` : sql``}
      ORDER BY id
    `,
  })

  return yield* recent(since)
})

const latestInput = (events: ReadonlyArray<ThreadEvent>) =>
  events.findLast(({ _tag }) => _tag === 'InputAccepted' || _tag === 'QuestionAnswered')?.sequence

const startedByThread = (events: ReadonlyArray<ThreadEvent>, runId: RunId) =>
  runInputs(events, runId).every((input) => input?._tag === 'InputQueued' && input.origin)

const interruptedRun = (
  events: ReadonlyArray<ThreadEvent>,
  { failure, runId } = projectThreadStatus(events, 0, false),
) => {
  const input = latestInput(events)

  return failure?.reason !== 'RunInterrupted' ||
    runId === undefined ||
    input === undefined ||
    (startedByThread(events, runId) && !queuedMessages(events).length)
    ? undefined
    : { runId, input }
}

export class RunHolds extends Context.Reference<{
  readonly held: (id: ThreadId) => Effect.Effect<boolean>
}>('@harness/server/RunHolds', {
  defaultValue: () => ({ held: () => Effect.succeed(false) }),
}) {}

const cancelInvitationWaits = (
  database: string,
  id: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
) => {
  const waits = waitsForRun(events, runId)

  if (waits.length === 0 || !waits.every(({ request }) => isInvitationWait(events, request))) {
    return Effect.void
  }

  return Effect.flatMap(ThreadStore, (store) =>
    store.appendBatch(
      id,
      waits.map(({ toolCallId }) => ({
        _tag: 'ToolCallFinished',
        runId,
        toolCallId,
        outcome: { _tag: 'Cancelled' },
      })),
      undefined,
      {
        threadId: id,
        after: events.at(-1)?.sequence ?? 0,
        tags: [...runLifecycleTags, 'InputQueued', 'ToolCallFinished'],
      },
    ),
  ).pipe(Effect.provide(ThreadStore.sqlite(database)), Effect.asVoid)
}

const waitingForDelivery = (
  events: ReadonlyArray<ThreadEvent>,
  run: { readonly runId: RunId; readonly input: number },
  delegates: boolean,
) =>
  (unreadBoardWake(events, run.runId) && !queuedMessages(events).length) ||
  waitingForAgent(events, { readyRun: run.runId }) ||
  (onlyInvitationReplies(events, run.runId, run.input) && !pendingPrivateInput(events)) ||
  (delegates && taskContinuation(events) === 'Ready')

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

  const recentRuns = (startup: boolean) =>
    Effect.gen(function* () {
      yield* Effect.provide(ThreadStore, ThreadStore.sqlite(database))

      const now = yield* Clock.currentTimeMillis

      return yield* readRecent(now - resumableAge, startup)
    }).pipe(Effect.scoped, Effect.provide(threadDatabaseReader(database)))

  const left = yield* recentRuns(true).pipe(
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

  const hold = Effect.flatMap(
    recentRuns(false),
    Effect.forEach(({ id }) => holdRun(id), { discard: true }),
  ).pipe(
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
    recent: boolean,
  ) {
    const events = yield* savedEvents(database, id)

    if (agentBusy(id) && !queuedMessages(events).length) {
      return
    }

    const status = projectThreadStatus(events, 0, false)

    if (status.status === 'Running' && status.runId) {
      return yield* cancelInvitationWaits(database, id, events, status.runId)
    }

    const run = interruptedRun(events, status)

    if (
      !recent ||
      run === undefined ||
      waitingForDelivery(events, run, delegates) ||
      !(yield* claim(id, run.input))
    ) {
      return
    }

    yield* Effect.logInfo('Continuing a run that the last server left open.', { id })

    yield* continueRun(id, queuedMessages(events).length ? 'Message' : undefined)
  })

  const resume = (execution: Pick<ThreadExecution['Service'], 'agentBusy' | 'continueRun'>) =>
    Effect.gen(function* () {
      const delegating = new Set(
        (yield* readOpenTaskRuns(database)).map(({ threadId }) => threadId),
      )

      yield* Effect.forEach(
        left,
        ({ id, recent }) =>
          resumeRun(execution, id, delegating.has(id), recent).pipe(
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
