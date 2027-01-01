import { BoardError } from '@harness/contracts/board'
import type {
  BoardAudience,
  BoardExpansion,
  BoardGoal,
  BoardProposal,
  BoardRecovery,
} from '@harness/contracts/board'
import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Equal } from 'effect'
import type { SqlClient } from 'effect/sql'

import type { BoardExecution } from './board-execution.ts'
import { teamQuestion } from './board-question.ts'

export const proposeTeam = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  actor: BoardExecution,
  goal: BoardGoal,
  audience: BoardAudience,
  expansion?: BoardExpansion,
  recovery?: BoardRecovery,
) {
  const [group] = yield* sql<{ readonly name: string | null }>`
    SELECT json_extract(thread_group, '$.name') AS name FROM threads WHERE id = ${actor.threadId}
  `

  const readers = yield* sql<{ readonly id: ThreadId; readonly title: string | null }>`
    SELECT t.id, t.title FROM room_members m JOIN threads t ON t.id = m.thread_id
    WHERE m.room = ${audience.room} ORDER BY t.id
  `

  if (
    !group?.name ||
    !Equal.equals(
      readers.map(({ id }) => id),
      audience.members,
    )
  ) {
    return yield* new BoardError({ reason: 'Changed' })
  }

  const proposal: BoardProposal = {
    ...goal,
    inputId: actor.inputId,
    audience,
    ...(expansion && { expansion }),
    ...(recovery && { recovery }),
  }

  const question = yield* teamQuestion(proposal, group.name, readers)

  return { _tag: 'Confirm' as const, question, proposal }
})
