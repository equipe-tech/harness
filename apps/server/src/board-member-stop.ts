import type { ThreadId } from '@harness/contracts/ids'
import { Clock, Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import type { ThreadExecution } from './thread-execution.ts'
import { unavailable } from './workspace-unavailable.ts'

type Execution = Pick<ThreadExecution['Service'], 'changes' | 'stopMember'>

const recordStop = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, member: ThreadId) {
  const now = yield* Clock.currentTimeMillis

  yield* sql`
    INSERT INTO board_stops(thread_id, objective, stopped_at)
    SELECT m.thread_id, b.objective, ${now} FROM room_members m JOIN team_boards b ON b.room = m.room
    WHERE m.thread_id = ${member}
    ON CONFLICT(thread_id, objective) DO UPDATE SET stopped_at = MAX(stopped_at, excluded.stopped_at)
  `

  return yield* sql<{ readonly source: ThreadId }>`
    UPDATE board_invitations SET retired = 1
    WHERE thread_id = ${member} AND retired = 0 AND NOT EXISTS (
      SELECT 1 FROM board_runs r
      WHERE r.thread_id = board_invitations.thread_id AND r.input_id = board_invitations.input_id
    )
    RETURNING source
  `
})

export const recordedMemberStop = (
  sql: SqlClient.SqlClient,
  { changes, stopMember }: Execution,
): Execution => ({
  changes,
  stopMember: Effect.fnUntraced(function* (member, since) {
    const recorded = yield* recordStop(sql, member).pipe(
      sql.withTransaction,
      Effect.mapError(unavailable),
      Effect.exit,
    )

    const stopped = yield* stopMember(member, since)
    const withdrawn = yield* recorded

    for (const { source } of withdrawn) {
      changes.publish(source, 'Durable')
    }

    if (withdrawn.length > 0) {
      changes.recheckBoard({ thread: member })
    }

    return stopped
  }),
})
