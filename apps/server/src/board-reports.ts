import { eventWriter } from '@harness/agent-loop/event-writer'
import {
  serverDatabase,
  threadDatabaseWriter,
  WriterOperation,
} from '@harness/agent-loop/thread-database'
import { BoardError, BoardReport } from '@harness/contracts/board'
import type { ObjectiveId } from '@harness/contracts/board'
import type { RoomId } from '@harness/contracts/ids'
import { ThreadId } from '@harness/contracts/ids'
import { Context, Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import { boardReaders } from './board-access.ts'
import type { ThreadExecution } from './thread-execution.ts'

export const boardReportSchema: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS board_reports (
    objective TEXT NOT NULL REFERENCES board_reviewers(objective),
    revision INTEGER NOT NULL CHECK (revision > 0),
    reviewer TEXT NOT NULL,
    delivery_id TEXT NOT NULL UNIQUE,
    assessment TEXT NOT NULL,
    text TEXT NOT NULL,
    delivered_sequence INTEGER CHECK (delivered_sequence > 0),
    PRIMARY KEY (objective, revision)
  ) STRICT, WITHOUT ROWID`,
  `CREATE TRIGGER IF NOT EXISTS board_report_delete AFTER DELETE ON threads
  BEGIN
    DELETE FROM board_reports WHERE reviewer=OLD.id;
  END`,
]

const pending = (sql: SqlClient.SqlClient) => sql`
  FROM board_reports p WHERE p.delivered_sequence IS NULL
    AND EXISTS (SELECT 1 ${boardReaders(sql)} AND b.objective=p.objective AND t.id=p.reviewer)
    AND NOT EXISTS (SELECT 1 FROM workspace_settings WHERE name='coordination' AND value='false')
    AND NOT EXISTS (SELECT 1 FROM board_reservations WHERE thread_id=p.reviewer)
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
    where.push(sql`p.reviewer IN ${sql.in([...batch.threads])}`)
  }

  if (batch.rooms.size) {
    where.push(
      sql`p.objective IN (SELECT objective FROM team_boards WHERE room IN ${sql.in([...batch.rooms])})`,
    )
  }

  if (batch.objectives.size) {
    where.push(sql`p.objective IN ${sql.in([...batch.objectives])}`)
  }

  return where.length ? sql.join(' OR ', false)(where) : sql`0`
}

export const pendingBoardReports = (reader: SqlClient.SqlClient, affected?: Affected) =>
  reader<{ readonly deliveryId: string; readonly threadId: ThreadId }>`
    SELECT p.delivery_id AS deliveryId,p.reviewer AS threadId ${pending(reader)} AND (${reportScope(reader, affected)}) ORDER BY p.objective, p.revision
  `

const validReport = Schema.is(
  Schema.Struct({
    ...BoardReport.fields,
    recipient: ThreadId,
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
      SELECT p.objective, p.revision, p.delivery_id AS deliveryId, p.text, p.reviewer AS recipient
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
      UPDATE board_reports SET delivered_sequence=${event.sequence}
      WHERE delivery_id=${deliveryId} RETURNING delivered_sequence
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
