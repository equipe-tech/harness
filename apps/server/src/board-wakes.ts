import { coordinationCheck } from '@harness/agent-loop/coordination-append'
import { parkedWithoutMessage, queuedMessages } from '@harness/agent-loop/run-authority'
import type { BoardWake } from '@harness/agent-loop/thread-coordination'
import { WriterOperation } from '@harness/agent-loop/thread-database'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import { ThreadStoreError } from '@harness/agent-loop/thread-store'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ObjectiveId } from '@harness/contracts/board'
import type { RoomId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Schedule } from 'effect'
import { Latch } from 'effect'
import { Statement } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import type { makeBoardReports } from './board-reports.ts'
import { pendingBoardReports } from './board-reports.ts'
import { offerBoardSignals, pendingBoardSignals } from './board-signals.ts'
import { jsonDigest } from './json-digest.ts'
import type { BoardChange } from './thread-changes.ts'
import type { ThreadExecution } from './thread-execution.ts'

type Candidate = {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly toolCallId: ToolCallId
  readonly operation: string
  readonly state?: 'Waiting' | 'Consumed' | 'Cancelled'
}

const batch = () => ({
  threads: new Set<ThreadId>(),
  owners: new Set<ThreadId>(),
  issuers: new Set<ThreadId>(),
  rooms: new Set<RoomId>(),
  objectives: new Set<ObjectiveId>(),
  retired: false,
})

type Batch = ReturnType<typeof batch>

export const makeBoardChanges = () => {
  const signal = Latch.makeUnsafe(true)
  let pending = batch()
  let startup = true

  const recheck = (change: BoardChange) => {
    if (change === 'Retired') {
      pending.retired = true
    } else if ('owner' in change) {
      pending.owners.add(change.owner)
    } else if ('thread' in change) {
      pending.threads.add(change.thread)

      pending.owners.add(change.thread)

      if (change.invitations) {
        pending.issuers.add(change.thread)
      }
    } else if ('room' in change) {
      pending.rooms.add(change.room)
    } else {
      pending.objectives.add(change.objective)
    }

    signal.openUnsafe()
  }

  const take = Effect.map(signal.await, () => {
    const current = startup ? undefined : pending

    signal.closeUnsafe()

    startup = false

    pending = batch()

    return current
  })

  return { recheck, take }
}

const affectedWaits = (sql: SqlClient.SqlClient, affected: Batch | undefined) => {
  if (!affected) {
    return { terminal: sql`1`, signals: sql`1` }
  }

  const { threads, owners, issuers, rooms, objectives, retired } = affected
  const waits: Array<Statement.Fragment> = []

  if (threads.size) {
    waits.push(
      sql`SELECT operation FROM board_waits WHERE settled=0 AND thread_id IN ${sql.in([...threads])}`,
    )
  }

  if (owners.size) {
    waits.push(sql`SELECT operation FROM board_waits WHERE state='Waiting' AND objective IN (
      SELECT objective FROM board_tasks WHERE owner IN ${sql.in([...owners])}
    )`)
  }

  if (rooms.size) {
    waits.push(sql`SELECT operation FROM board_waits WHERE settled=0 AND objective IN (
      SELECT id FROM board_objectives WHERE room IN ${sql.in([...rooms])}
    )`)
  }

  if (objectives.size) {
    waits.push(
      sql`SELECT operation FROM board_waits WHERE settled=0 AND objective IN ${sql.in([...objectives])}`,
    )
  }

  const scope = () => sql`w.operation IN (${sql.join(' UNION ALL ', false)(waits)})`
  const signals = waits.length ? scope() : undefined

  if (retired) {
    waits.push(sql`SELECT operation FROM board_waits WHERE settled=0 AND state='Cancelled'`)
  } else if (issuers.size) {
    waits.push(sql`SELECT operation FROM board_waits WHERE settled=0 AND request IN (
      SELECT input_id FROM board_invitations WHERE source IN ${sql.in([...issuers])}
    )`)
  }

  return { terminal: scope(), signals }
}

const followups = (reader: SqlClient.SqlClient, scope: Statement.Fragment) => reader<Candidate>`
  SELECT w.thread_id AS threadId,w.run_id AS runId,w.tool_call_id AS toolCallId,w.operation,w.state
  FROM board_waits w JOIN threads t ON t.id=w.thread_id
  WHERE w.settled=0 AND t.coordinator IS NULL AND ${scope} AND (w.state<>'Waiting' OR EXISTS (
    SELECT 1 FROM thread_events q WHERE q.thread_id=w.thread_id AND q.sequence>w.sequence
      AND json_extract(q.payload,'$._tag')='InputQueued'
  ))
`

const boardWakeQuery = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  runId: RunId,
  wake: string | BoardWake,
) => {
  const peer = typeof wake === 'string' ? undefined : wake.invitation

  const { query, params } = coordinationCheck({
    coordination: peer?.origin.invitation
      ? {
          source: peer.origin.thread,
          target: threadId,
          invitation: {
            target: threadId,
            objective: peer.origin.invitation,
            request: peer.origin.request,
            inputId: peer.inputId,
            runId,
          },
        }
      : { source: threadId },
  })

  const identity =
    typeof wake === 'string'
      ? sql`w.operation=${wake} AND w.state<>'Cancelled'`
      : sql`w.state='Consumed' AND w.tool_call_id=${wake.toolCallId} AND w.sequence=${wake.sequence}
       AND w.request IS ${peer?.origin.request ?? null}
       AND w.operation=${jsonDigest([threadId, runId, wake.toolCallId])}
       AND EXISTS (
         SELECT 1 FROM board_signals s CROSS JOIN (SELECT ${wake.result} AS result)
         WHERE s.operation=w.operation AND s.state='Consumed' AND s.thread_id=w.thread_id
           AND s.objective=w.objective AND CASE WHEN json_valid(result) THEN
             w.until=json_extract(result,'$.until') AND s.task=json_extract(result,'$.task')
             AND s.revision=json_extract(result,'$.revision') END
       )`

  const settlement = typeof wake === 'string' ? sql`w.settled=0` : wakeSettlement(sql, wake)

  return sql`
   SELECT 1 FROM board_waits w JOIN board_runs b ON b.thread_id=w.thread_id AND b.run_id=w.run_id
   JOIN board_objectives o ON o.id=b.objective AND o.id=w.objective
   JOIN room_members m ON m.room=o.room AND m.thread_id=w.thread_id
   JOIN threads t ON t.id=w.thread_id
   WHERE w.thread_id=${threadId} AND w.run_id=${runId} AND b.revoked=0
     AND ${identity} AND ${settlement}
     AND t.read_only=0 AND NOT EXISTS(SELECT 1 FROM thread_starts WHERE id=w.thread_id)
     AND EXISTS (${sql.unsafe(query, params)})
 `
}

const wakeSettlement = (sql: SqlClient.SqlClient, { accepted, paused, checkpoint }: BoardWake) => {
  if (!accepted && !checkpoint && !paused) {
    return sql`w.settled=0`
  }

  const acceptedNote = accepted
    ? sql`EXISTS (
    SELECT 1 FROM thread_events a WHERE a.thread_id=w.thread_id AND a.sequence>w.sequence
    AND json_extract(a.payload,'$._tag')='InputAccepted'
    AND json_extract(a.payload,'$.inputId')=${accepted}
    AND json_extract(a.payload,'$.runId')=w.run_id
  )`
    : sql`1`

  const anchor = checkpoint
    ? sql`e.sequence=${checkpoint.sequence} AND json_extract(e.payload,'$._tag')=${checkpoint._tag}`
    : accepted
      ? sql`json_extract(e.payload,'$._tag')='InputAccepted' AND json_extract(e.payload,'$.inputId')=${accepted}`
      : sql`e.sequence=${paused ?? null} AND json_extract(e.payload,'$._tag')='RunPaused'
      AND json_extract(e.payload,'$.reason') IN ('ThreadStoreFailed','InvalidRequest','ProviderUnavailable')
      AND EXISTS (
        SELECT 1 FROM thread_events d WHERE d.thread_id=e.thread_id AND d.sequence=e.sequence-1
          AND json_extract(d.payload,'$._tag')='InputWithdrawn'
          AND json_extract(d.payload,'$.inputId')=json_extract(e.payload,'$.failedBoardNote')
      )`

  return sql`w.settled=1 AND ${acceptedNote} AND EXISTS (
    SELECT 1 FROM thread_events e WHERE e.thread_id=w.thread_id AND e.sequence>w.sequence
      AND json_extract(e.payload,'$.runId')=w.run_id AND ${anchor}
      AND NOT EXISTS (
        SELECT 1 FROM thread_events later
        WHERE later.thread_id=e.thread_id AND later.sequence>e.sequence
          AND json_extract(later.payload,'$._tag') IN (
            'InputQueued','InputAccepted','RunCancelled','RunEnded','RunPaused',
            'ProviderAccountChanged','ItemCompleted','QuestionAsked','QuestionAnswered','ResponseEnded','ResponseRetryScheduled'
          )
      )
  )`
}

const boardWakeAccess = (
  sql: SqlClient.SqlClient,
  thread: ThreadId,
  run: RunId,
  wake: string | BoardWake,
) => boardWakeQuery(sql, thread, run, wake).pipe(Effect.map((rows) => rows.length > 0))

export const confirmBoardWake = (
  reader: SqlClient.SqlClient,
  writer: SqlClient.SqlClient,
  recheck: (change: BoardChange) => void,
) =>
  Effect.fnUntraced(
    function* (thread: ThreadId, run: RunId, wake: BoardWake, dispatch?: boolean) {
      if (!dispatch) {
        return yield* boardWakeAccess(reader, thread, run, wake).pipe(
          Effect.retry({ times: 3, schedule: Schedule.exponential('100 millis') }),
          Effect.tapError(() => Effect.sync(() => recheck({ thread }))),
        )
      }

      const query = boardWakeQuery(writer, thread, run, wake)
      const preview = yield* writer.withTransaction(query)

      if (!preview.length) {
        return false
      }

      const connection = yield* writer.reserve

      const reserved = Statement.make(
        Effect.succeed(connection),
        Statement.makeCompilerSqlite(),
        [],
        undefined,
      )

      return (yield* reserved`${query}`).length > 0
    },
    Effect.mapError((cause) => new ThreadStoreError({ operation: 'read', cause })),
  )

const wakeForStoppedOwners = Effect.fnUntraced(function* (
  reader: SqlClient.SqlClient,
  writer: SqlClient.SqlClient,
  affected: Batch | undefined,
) {
  if (affected && !affected.owners.size && !affected.retired) {
    return
  }

  const waiting = yield* reader<{ readonly objective: ObjectiveId }>`
    SELECT DISTINCT s.objective FROM board_stopped_tasks s
    JOIN board_waits w ON w.objective=s.objective AND w.state='Waiting' AND w.until<>'Review'
    WHERE ${affected && !affected.retired ? reader`s.owner IN ${reader.in([...affected.owners])}` : reader`1`}
      AND NOT EXISTS (
        SELECT 1 FROM board_signal_causes c WHERE c.task=s.task AND c.kind='Stop'
          AND c.occurrence=s.sequence AND c.active=1
      )
  `

  for (const { objective } of waiting) {
    yield* writer
      .withTransaction(offerBoardSignals(writer, objective))
      .pipe(Effect.provideService(WriterOperation, 'SQL'))

    affected?.objectives.add(objective)
  }
})

const retry = Schedule.min([Schedule.exponential('200 millis'), Schedule.spaced('30 seconds')])

export const startBoardWakes = Effect.fnUntraced(function* (
  reader: SqlClient.SqlClient,
  writer: SqlClient.SqlClient,
  execution: ThreadExecution['Service'],
  changed: ReturnType<typeof makeBoardChanges>,
  enabled: boolean,
  store: ThreadStore['Service'],
  deliver: Effect.Success<ReturnType<typeof makeBoardReports>> | undefined,
) {
  const { changes, agentBusy, resumeAgent } = execution
  const released = new Set<ThreadId>()

  if (execution.watches) {
    yield* execution.watches.rooms.subscribe((room) => changed.recheck({ room }))
  }

  yield* changes.onBoardChange((change) => {
    if (change === 'Retired' || !('released' in change)) {
      changed.recheck(change)
    } else if (released.delete(change.released)) {
      changed.recheck({ thread: change.released })
    } else if (enabled) {
      changed.recheck({ owner: change.released })
    }
  })

  const submit = Effect.fnUntraced(function* (candidate: Candidate) {
    const { threadId, runId, toolCallId, state } = candidate

    const busy = () => {
      released.add(threadId)
    }

    if (agentBusy(threadId)) {
      return busy()
    }

    const events = yield* store.read(threadId)

    if (projectThreadRun(events).runId !== runId) {
      return
    }

    if (queuedMessages(events).length) {
      return yield* execution.continueRun(threadId, 'Message')
    }

    if (state === 'Cancelled') {
      return yield* execution
        .cancel(threadId, {
          runId,
          cause: 'BoardWait',
          paused: (saved) => parkedWithoutMessage(saved, runId, toolCallId),
        })
        .pipe(
          Effect.catchIf(
            (error) => error.reason === 'InvalidInput',
            () => Effect.void,
          ),
        )
    }

    if (
      state === 'Waiting' ||
      !enabled ||
      !(yield* boardWakeAccess(reader, threadId, runId, candidate.operation))
    ) {
      return
    }

    yield* resumeAgent(threadId, { board: runId, toolCallId, busy, ...(state && { phase: state }) })
  })

  const failures = yield* Latch.make()
  const failed = new Set<ThreadId>()

  const retryFailed = failures.await.pipe(
    Effect.andThen(failures.close),
    Effect.andThen(Effect.sleep('2 seconds')),
    Effect.andThen(
      Effect.sync(() => {
        for (const thread of failed) {
          changed.recheck({ thread })
        }

        failed.clear()
      }),
    ),
    Effect.forever,
  )

  yield* Effect.forkScoped(retryFailed)

  const reconcile = (candidate: Candidate) =>
    submit(candidate).pipe(
      Effect.retry({
        schedule: retry,
        times: 3,
        while: (error) =>
          error._tag !== 'WorkspaceError' || ['Busy', 'Unavailable'].includes(error.reason),
      }),
      Effect.catch((error) => {
        if (error._tag !== 'WorkspaceError' || ['Busy', 'Unavailable'].includes(error.reason)) {
          failed.add(candidate.threadId)

          failures.openUnsafe()
        }

        return Effect.logWarning('Could not resume the Board listener.', {
          threadId: candidate.threadId,
          error,
        })
      }),
    )

  const deliverReports = Effect.fnUntraced(function* (affected: Batch | undefined) {
    if (!deliver) {
      return
    }

    const reports = yield* pendingBoardReports(reader, affected)

    for (const { deliveryId, threadId } of reports) {
      yield* deliver(deliveryId).pipe(
        Effect.catch((error) =>
          Effect.andThen(
            Effect.logWarning('Could not deliver a Board report.', { error }).pipe(
              Effect.tap(() => Effect.sync(() => failed.add(threadId))),
            ),
            failures.open,
          ),
        ),
      )
    }
  })

  const dispatch = Effect.fnUntraced(function* (affected: Batch | undefined) {
    if (enabled && (!affected || affected.retired)) {
      const refunds = yield* writer<{ readonly room: RoomId }>`
        DELETE FROM board_refunded_rooms RETURNING room
      `

      for (const { room } of refunds) {
        affected?.rooms.add(room)
      }
    }

    yield* deliverReports(affected)

    if (enabled) {
      yield* wakeForStoppedOwners(reader, writer, affected)
    }

    const scope = affectedWaits(reader, affected)
    const terminal = yield* followups(reader, scope.terminal)

    const signals =
      enabled && scope.signals ? yield* pendingBoardSignals(reader, scope.signals) : []

    yield* Effect.forEach([...terminal, ...signals], reconcile, { concurrency: 4, discard: true })
  })

  yield* changed.take.pipe(
    Effect.flatMap((affected) =>
      dispatch(affected).pipe(
        Effect.tapError((error) =>
          Effect.logWarning('Could not recover Board listeners.', { error }),
        ),
        Effect.retry(retry),
      ),
    ),
    Effect.forever,
    Effect.forkScoped,
  )
})
