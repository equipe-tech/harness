import { BoardError } from '@harness/contracts/board'
import type { BoardProposal } from '@harness/contracts/board'
import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Equal } from 'effect'
import type { SqlClient } from 'effect/sql'

import type { BoardExecution } from './board-execution.ts'
import { teamQuestion } from './board-question.ts'
import type { QuestionDetails } from './board-question.ts'

export const proposeTeam = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  actor: BoardExecution,
  proposal: BoardProposal,
  details: Pick<QuestionDetails, 'expansion' | 'current'> = {},
) {
  const [group] = yield* sql<{ readonly name: string | null }>`
    SELECT json_extract(thread_group, '$.name') AS name FROM threads WHERE id = ${actor.threadId}
  `

  const readers = yield* sql<{ readonly id: ThreadId; readonly title: string | null }>`
    SELECT t.id, t.title FROM room_members m JOIN threads t ON t.id = m.thread_id
    WHERE m.room = (SELECT room FROM room_members WHERE thread_id = ${actor.threadId}) ORDER BY t.id
  `

  if (!group?.name) {
    return yield* new BoardError({ reason: 'Changed' })
  }

  const held = yield* sql<{ readonly member: ThreadId; readonly title: string }>`
    SELECT t.owner AS member, json_extract(t.body, '$.title') AS title
    FROM room_members m JOIN board_tasks t ON t.owner = m.thread_id AND t.finished IS NULL
    WHERE m.room = (SELECT room FROM room_members WHERE thread_id = ${actor.threadId})
  `

  const question = yield* teamQuestion(proposal, { ...details, name: group.name, readers, held })

  return { _tag: 'Confirm' as const, question, proposal }
})

export const askUnlessApproved = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  actor: BoardExecution,
  proposal: BoardProposal,
  details?: Pick<QuestionDetails, 'current'>,
) {
  const decision = actor.decisions.findLast((entry) => Equal.equals(entry.proposal, proposal))

  if (decision?.action === 'Declined') {
    return yield* new BoardError({ reason: 'Denied' })
  }

  return decision?.action === 'Approved'
    ? undefined
    : yield* proposeTeam(sql, actor, proposal, details)
})
