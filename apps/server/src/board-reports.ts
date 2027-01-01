import { eventWriter } from '@harness/agent-loop/event-writer'
import {
  serverDatabase,
  threadDatabaseWriter,
  WriterOperation,
} from '@harness/agent-loop/thread-database'
import { BoardError, BoardReport, BoardReview } from '@harness/contracts/board'
import type { ObjectiveId } from '@harness/contracts/board'
import type { RoomId } from '@harness/contracts/ids'
import { ThreadId } from '@harness/contracts/ids'
import { Context, Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import type { ThreadExecution } from './thread-execution.ts'

const originalRecipient = 'SELECT id FROM board_objectives WHERE origin = OLD.id'

export const boardReportSchema: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS board_reports (
    objective TEXT NOT NULL REFERENCES board_reviewers(objective),
    revision INTEGER NOT NULL CHECK (revision > 0),
    generation INTEGER NOT NULL CHECK (generation > 0),
    delivery_id TEXT NOT NULL UNIQUE,
    assessment TEXT NOT NULL,
    text TEXT NOT NULL,
    PRIMARY KEY (objective, revision)
  ) STRICT, WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS board_report_receipts (
    objective TEXT NOT NULL,
    revision INTEGER NOT NULL,
    recipient TEXT NOT NULL,
    delivery_id TEXT NOT NULL UNIQUE,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    PRIMARY KEY (objective, revision),
    FOREIGN KEY (objective, revision) REFERENCES board_reports(objective, revision)
  ) STRICT, WITHOUT ROWID`,
  `CREATE TRIGGER IF NOT EXISTS board_report_delete AFTER DELETE ON threads
  BEGIN
    DELETE FROM board_report_receipts WHERE objective IN (${originalRecipient});
    DELETE FROM board_reports WHERE objective IN (${originalRecipient});
  END`,
]

const pending = (sql: SqlClient.SqlClient) => sql`
  FROM board_reports p
  JOIN board_reviewers a ON a.objective=p.objective AND a.generation=p.generation
    AND a.sealed_revision=p.revision
  JOIN board_objectives o ON o.id=p.objective AND o.revision=p.revision
  JOIN team_boards b ON b.room=o.room
  JOIN rooms r ON r.id=b.room AND r.project=b.project AND r.group_id=b.group_id
  JOIN room_members m ON m.room=r.id AND m.thread_id=a.reviewer
  JOIN threads t ON t.id=m.thread_id
  WHERE o.paused=0 AND t.read_only=0 AND t.side_access IS NULL
    AND NOT EXISTS (SELECT 1 FROM board_report_receipts d
      WHERE d.objective=p.objective AND d.revision=p.revision)
    AND NOT EXISTS (SELECT 1 FROM workspace_settings WHERE name='coordination' AND value='false')
    AND NOT EXISTS (SELECT 1 FROM projects WHERE path=r.project AND removed_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM board_reservations WHERE thread_id=t.id)
    AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id=t.id)
    AND NOT EXISTS (SELECT 1 FROM agent_thread_starts WHERE id=t.id AND request_digest IS NOT NULL)
`

type Affected = {
  readonly retired: boolean
  readonly threads: ReadonlySet<ThreadId>
  readonly rooms: ReadonlySet<RoomId>
  readonly objectives: ReadonlySet<ObjectiveId>
}

const reportScope = (sql: SqlClient.SqlClient, batch?: Affected) => {
  if (!batch || batch.retired) {
    return sql`1`
  }

  const where = []

  if (batch.threads.size) {
    where.push(sql`a.reviewer IN ${sql.in([...batch.threads])}`)
  }

  if (batch.rooms.size) {
    where.push(sql`o.room IN ${sql.in([...batch.rooms])}`)
  }

  if (batch.objectives.size) {
    where.push(sql`p.objective IN ${sql.in([...batch.objectives])}`)
  }

  return where.length ? sql.join(' OR ', false)(where) : sql`0`
}

export const pendingBoardReports = (reader: SqlClient.SqlClient, affected?: Affected) =>
  reader<{ readonly deliveryId: string; readonly threadId: ThreadId }>`
    SELECT p.delivery_id AS deliveryId,a.reviewer AS threadId ${pending(reader)} AND (${reportScope(reader, affected)}) ORDER BY p.objective, p.revision
  `

const validReport = Schema.is(
  Schema.Struct({
    ...BoardReport.fields,
    recipient: ThreadId,
    generation: BoardReview.fields.generation,
    assessment: BoardReview.fields.assessment,
  }),
)

export const makeBoardReports = Effect.fnUntraced(function* (
  database: string,
  execution: ThreadExecution['Service'],
) {
  const sql = Context.get(yield* Layer.build(threadDatabaseWriter(database)), SqlClient.SqlClient)
  const resident = yield* serverDatabase(database)
  const append = eventWriter(sql)
  const busy = new Set<ThreadId>()

  yield* execution.changes.onBoardChange((released) => {
    if (released !== 'Retired' && 'released' in released && busy.delete(released.released)) {
      execution.changes.recheckBoard({ thread: released.released })
    }
  })

  const deliver = Effect.fnUntraced(function* (deliveryId: string, releasing?: ThreadId) {
    const [report] = yield* sql`
      SELECT p.objective, p.revision, p.generation, p.delivery_id AS deliveryId,
        p.assessment, p.text, a.reviewer AS recipient
      ${pending(sql)} AND p.delivery_id=${deliveryId}
    `

    if (!validReport(report) || report.deliveryId !== deliveryId) {
      return
    }

    const { recipient, objective, revision, text } = report

    if (releasing && releasing !== recipient) {
      return
    }

    if (!releasing && execution.agentBusy(recipient)) {
      busy.add(recipient)

      return
    }

    const event = yield* append(recipient, {
      _tag: 'BoardReportDelivered',
      objective,
      revision,
      deliveryId,
      text,
    })

    const [receipt] = yield* sql`
      INSERT INTO board_report_receipts(objective, revision, recipient, delivery_id, sequence)
      VALUES (${objective}, ${revision}, ${recipient}, ${deliveryId}, ${event.sequence})
      RETURNING sequence
    `

    if (!receipt) {
      return yield* new BoardError({ reason: 'Unavailable' })
    }

    yield* sql.afterCommit(
      Effect.sync(() => {
        resident?.notifyHistory(recipient)

        execution.signalCommitted?.(recipient, event)

        execution.changes.publish(recipient, 'Durable')
      }),
    )
  })

  return (deliveryId: string, releasing?: ThreadId) =>
    sql.withTransaction(deliver(deliveryId, releasing)).pipe(
      Effect.provideService(WriterOperation, 'SQL'),
      Effect.catchDefect(() => Effect.fail(new BoardError({ reason: 'Unavailable' }))),
      Effect.mapError(() => new BoardError({ reason: 'Unavailable' })),
    )
})
