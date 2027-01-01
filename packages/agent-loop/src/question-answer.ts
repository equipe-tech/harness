import type { InputId, ThreadId } from '@harness/contracts/ids'
import { fitsQuestions, replyText } from '@harness/contracts/question'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Data, Effect } from 'effect'

import { AttachmentError } from './attachment-store.ts'
import { approvesPeers, approvesRecovery } from './run-authority.ts'
import { recordRunCancellation } from './run-cancellation.ts'
import type { Submission } from './thread-input.ts'
import { liveTeamQuestionAction, ordinaryQuestionId, teamQuestionId } from './thread-status.ts'
import type { PendingQuestion, TeamPlanning } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'

export class AnswerRejected extends Data.TaggedError('AnswerRejected')<{
  readonly reason:
    | 'QuestionClosed'
    | 'InvalidAnswer'
    | 'TeamPlanningUnavailable'
    | 'TeamProposalChanged'
}> {}

const targetsQuestion = (
  threadId: ThreadId,
  question: PendingQuestion,
  answer: Submission['answer'],
) =>
  question.team
    ? answer?.toolCallId === teamQuestionId(threadId, question.sequence)
    : !answer || answer.toolCallId === ordinaryQuestionId(question.toolCallId)

const validateAnswer = Effect.fnUntraced(function* (
  { questions }: PendingQuestion,
  { text, attachmentIds, mentions, answer }: Submission,
) {
  if (attachmentIds.length > 0) {
    return yield* new AttachmentError({ reason: 'QuestionAttachmentsUnsupported' })
  }

  if (
    mentions.length > 0 ||
    (answer &&
      !(fitsQuestions(questions, answer.reply) && replyText(questions, answer.reply) === text))
  ) {
    return yield* new AnswerRejected({ reason: 'InvalidAnswer' })
  }
})

const answerGuard = (source: ThreadId, { team }: PendingQuestion, answer: Submission['answer']) => {
  if (!team) {
    return
  }

  const approval = team.recovery ? approvesRecovery : approvesPeers

  const peerProposal =
    (team.expansion || team.recovery) && answer && approval(answer.reply) ? team : undefined

  return { coordination: { source, ...(peerProposal && { peerProposal }) } }
}

const answerEvent = (
  inputId: InputId,
  { text, answer }: Submission,
  question: PendingQuestion,
): ThreadEventData => ({
  _tag: 'QuestionAnswered',
  runId: question.runId,
  toolCallId: question.toolCallId,
  inputId,
  text,
  ...(answer && { reply: answer.reply }),
  ...(question.team && { teamQuestionSequence: question.sequence }),
})

const rejectedApproval = Effect.fnUntraced(function* (
  threadId: ThreadId,
  question: PendingQuestion,
  planning: TeamPlanning,
) {
  const action = yield* liveTeamQuestionAction(threadId, question, planning)

  return yield* new AnswerRejected({
    reason: action === 'Confirm' ? 'TeamProposalChanged' : 'TeamPlanningUnavailable',
  })
})

export const commitAnswer = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
  question: PendingQuestion | undefined,
  inputId: InputId,
  submission: Submission,
  planning: TeamPlanning,
) {
  if (!question || !targetsQuestion(threadId, question, submission.answer)) {
    return yield* new AnswerRejected({ reason: 'QuestionClosed' })
  }

  yield* validateAnswer(question, submission)

  const { text, answer } = submission
  const { runId, toolCallId } = question

  const event = answerEvent(inputId, submission, question)
  const guard = answerGuard(threadId, question, answer)

  const unavailable = () =>
    answer?.reply._tag === 'Dismissed'
      ? Effect.asVoid(recordRunCancellation(store, threadId, runId, events, undefined, [event]))
      : Effect.fail(new AnswerRejected({ reason: 'TeamPlanningUnavailable' }))

  if (
    question.team &&
    (yield* liveTeamQuestionAction(threadId, question, planning)) === 'DismissOnly'
  ) {
    return yield* unavailable()
  }

  const batch: ReadonlyArray<ThreadEventData> = [
    event,
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: { _tag: 'Completed', content: text },
    },
  ]

  const saved = yield* store.appendBatch(threadId, batch, undefined, guard)

  if (guard && !saved.length) {
    return yield* guard.coordination.peerProposal
      ? rejectedApproval(threadId, question, planning)
      : unavailable()
  }
})
