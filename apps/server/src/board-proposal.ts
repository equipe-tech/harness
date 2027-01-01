import { BoardError } from '@harness/contracts/board'
import type { BoardAudience, BoardGoal, BoardProposal } from '@harness/contracts/board'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { replyText } from '@harness/contracts/question'
import type { QuestionReply } from '@harness/contracts/question'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Equal } from 'effect'
import type { SqlClient } from 'effect/sql'

import type { BoardExecution } from './board-execution.ts'
import { teamQuestion, useTeamGroup } from './board-question.ts'

type Answer = Extract<ThreadEvent, { _tag: 'QuestionAnswered' }>

const agreed = (reply: QuestionReply) => {
  if (reply._tag !== 'Answered' || reply.answers.length !== 1) {
    return false
  }

  const [answer] = reply.answers

  return (
    answer?.choices.length === 1 && answer.choices[0] === useTeamGroup && answer.text === undefined
  )
}

const proposalFor = (events: ReadonlyArray<ThreadEvent>, answer: Answer) => {
  const questions = events.filter(
    (event) => event._tag === 'QuestionAsked' && event.toolCallId === answer.toolCallId,
  )

  const [question] = questions

  if (
    questions.length === 1 &&
    question?._tag === 'QuestionAsked' &&
    question.runId === answer.runId &&
    question.sequence < answer.sequence
  ) {
    return question
  }
}

export const confirmedTeam = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  inputId: InputId,
) => {
  const answer = events.findLast(
    (event): event is Answer => event._tag === 'QuestionAnswered' && event.runId === runId,
  )

  if (!answer?.reply || !agreed(answer.reply)) {
    return
  }

  const question = proposalFor(events, answer)

  if (
    question?.team?.inputId === inputId &&
    replyText(question.questions, answer.reply) === answer.text
  ) {
    return { proposal: question.team, answer }
  }
}

export const proposeTeam = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  actor: BoardExecution,
  goal: BoardGoal,
  audience: BoardAudience,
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

  const proposal: BoardProposal = { ...goal, inputId: actor.inputId, audience }
  const question = yield* teamQuestion(proposal, group.name, readers)

  return { _tag: 'Confirm' as const, question, proposal }
})
