import { InputId } from '@harness/contracts/ids'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import { attachmentCountLimit } from '@harness/contracts/input-attachment'
import type { AttachmentId } from '@harness/contracts/input-attachment'
import { mentionsFit, sameMentions } from '@harness/contracts/mention'
import type { Mention, SubmittedMention } from '@harness/contracts/mention'
import { fitsQuestions, QuestionReply, replyText } from '@harness/contracts/question'
import type { Delivery, ThreadEvent } from '@harness/contracts/thread-event'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { Data, Deferred, Effect, Schema } from 'effect'

import { AttachmentError } from './attachment-store.ts'
import type { AttachmentStore } from './attachment-store.ts'
import { submittedInput } from './input-queue.ts'
import type { PendingInput } from './input-queue.ts'
import type { ThreadControl } from './thread-control.ts'
import {
  delegatedWorkers,
  projectPendingQuestion,
  projectThreadRun,
  runIsObserved,
} from './thread-status.ts'
import type { PendingQuestion } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'

class InputIdConflict extends Data.TaggedError('InputIdConflict')<{
  readonly inputId: InputId
}> {}

class AnswerRejected extends Data.TaggedError('AnswerRejected')<{
  readonly reason: 'QuestionClosed' | 'InvalidAnswer'
}> {}

export class InvalidMentions extends Data.TaggedError('InvalidMentions') {}

class ContinuationRejected extends Data.TaggedError('ContinuationRejected') {}

class RunChanged extends Data.TaggedError('RunChanged') {}

export type InputRejection =
  | InputIdConflict
  | AnswerRejected
  | AttachmentError
  | InvalidMentions
  | ContinuationRejected
  | RunChanged

export type QuestionAnswerInput = NonNullable<SubmitThreadInput['answer']>

export type Submission = {
  readonly steerRunId?: RunId | undefined
  readonly text: string
  readonly attachmentIds: ReadonlyArray<AttachmentId>
  readonly mentions: ReadonlyArray<SubmittedMention>
  readonly answer?: QuestionAnswerInput | undefined
  readonly continuation?: boolean | undefined
  readonly model?: string | undefined
}

export const sameAttachmentIds = (
  left: ReadonlyArray<AttachmentId> = [],
  right: ReadonlyArray<AttachmentId> = [],
) => left.length === right.length && left.every((id, index) => id === right[index])

const sameReply = Schema.toEquivalence(QuestionReply)

export const sameAnswer = (
  left: QuestionAnswerInput | undefined,
  right: QuestionAnswerInput | undefined,
) =>
  left === undefined || right === undefined
    ? left === right
    : left.toolCallId === right.toolCallId && sameReply(left.reply, right.reply)

const savedAnswer = (
  prior: NonNullable<ReturnType<typeof submittedInput>>,
): QuestionAnswerInput | undefined =>
  prior._tag === 'QuestionAnswered' && prior.reply !== undefined
    ? { toolCallId: prior.toolCallId, reply: prior.reply }
    : undefined

const sameDelivery = (
  queued: PendingInput | undefined,
  { steerRunId, continuation = false }: Submission,
) => queued?.steerRunId === steerRunId && (queued?.continuation === true) === continuation

export const matchInput = (
  prior: NonNullable<ReturnType<typeof submittedInput>>,
  submission: Submission,
) => {
  const queued = prior._tag === 'InputQueued' ? prior : undefined
  const { text, attachmentIds, mentions, answer } = submission

  return (
    prior.text === text &&
    sameDelivery(queued, submission) &&
    sameAttachmentIds(
      queued?.attachments.map(({ id }) => id),
      attachmentIds,
    ) &&
    sameMentions(queued?.mentions ?? [], mentions) &&
    sameAnswer(savedAnswer(prior), answer)
  )
}

const validateInputAttachments = Effect.fnUntraced(function* (count: number, imageInput: boolean) {
  if (count > attachmentCountLimit) {
    return yield* new AttachmentError({ reason: 'TooManyAttachments' })
  }

  if (count > 0 && !imageInput) {
    return yield* new AttachmentError({ reason: 'ImageInputUnsupported' })
  }
})

const resolveInputAttachments = Effect.fnUntraced(function* (
  ids: ReadonlyArray<AttachmentId>,
  imageInput: boolean,
  store: AttachmentStore['Service'] | undefined,
) {
  yield* validateInputAttachments(ids.length, imageInput)

  if (ids.length === 0) {
    return []
  }

  if (!store) {
    return yield* new AttachmentError({ reason: 'AttachmentStoreUnavailable' })
  }

  return yield* Effect.forEach(ids, store.find)
})

const commitAnswer = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  question: PendingQuestion | undefined,
  inputId: InputId,
  { text, attachmentIds, mentions, answer }: Submission,
) {
  if (
    question === undefined ||
    (answer !== undefined && question.toolCallId !== answer.toolCallId)
  ) {
    return yield* new AnswerRejected({ reason: 'QuestionClosed' })
  }

  if (attachmentIds.length > 0) {
    return yield* new AttachmentError({ reason: 'QuestionAttachmentsUnsupported' })
  }

  if (mentions.length > 0) {
    return yield* new AnswerRejected({ reason: 'InvalidAnswer' })
  }

  const { runId, toolCallId, questions } = question

  if (
    answer !== undefined &&
    !(fitsQuestions(questions, answer.reply) && replyText(questions, answer.reply) === text)
  ) {
    return yield* new AnswerRejected({ reason: 'InvalidAnswer' })
  }

  yield* store.appendBatch(threadId, [
    {
      _tag: 'QuestionAnswered',
      runId,
      toolCallId,
      inputId,
      text,
      ...(answer !== undefined && { reply: answer.reply }),
    },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: { _tag: 'Completed', content: text },
    },
  ])
})

const ownWorkers = (mentions: ReadonlyArray<SubmittedMention>, workers: ReadonlyArray<ThreadId>) =>
  mentions.every(({ target }) => target._tag !== 'Worker' || workers.includes(target.thread))

export const resolveSubmission = Effect.fnUntraced(function* (
  { text, attachmentIds, mentions }: Submission,
  imageInput: boolean,
  store: AttachmentStore['Service'] | undefined,
  workers: ReadonlyArray<ThreadId>,
) {
  const attachments = yield* resolveInputAttachments(attachmentIds, imageInput, store)

  if (!mentionsFit(text, mentions, attachments) || !ownWorkers(mentions, workers)) {
    return yield* new InvalidMentions()
  }

  return attachments
})

export const continuationInput = (inputId: InputId, model?: string) => ({
  text: '',
  delivery: 'Interrupt' as const,
  inputId,
  attachmentIds: [],
  mentions: [],
  account: undefined,
  continuation: true,
  model,
})

type LoopInput = Submission & {
  readonly mentions: ReadonlyArray<Mention>
  readonly inputId: InputId | undefined
  readonly delivery: Delivery
  readonly account: string | undefined
}

const acceptsInterrupt = (
  events: ReadonlyArray<ThreadEvent>,
  { phase }: ThreadControl,
  runId: RunId,
) => {
  const run = projectThreadRun(events)

  if (run.runId !== runId || projectPendingQuestion(events, runId)) {
    return false
  }

  if (phase._tag === 'Idle') {
    return runIsObserved(events, false, run)
  }

  return 'stop' in phase && phase.run.id === runId && !Deferred.isDoneUnsafe(phase.run.cancel)
}

const queueContinuation = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  inputId: InputId,
  { delivery, model }: LoopInput,
  question: PendingQuestion | undefined,
) {
  if (question !== undefined) {
    return yield* new ContinuationRejected()
  }

  yield* store.append(threadId, {
    _tag: 'InputQueued',
    inputId,
    text: '',
    delivery,
    attachments: [],
    mentions: [],
    continuation: true,
    ...(model && { model }),
  })

  return { inputId, interrupt: delivery === 'Interrupt' }
})

const repeatedInput = (
  prior: NonNullable<ReturnType<typeof submittedInput>>,
  submission: LoopInput,
  inputId: InputId,
  events: ReadonlyArray<ThreadEvent>,
) => {
  if (!matchInput(prior, submission)) {
    return Effect.fail(new InputIdConflict({ inputId }))
  }

  if (
    submission.steerRunId &&
    events.some((event) => event._tag === 'InputWithdrawn' && event.inputId === inputId)
  ) {
    return Effect.fail(new RunChanged())
  }

  return Effect.succeed({ inputId, interrupt: false })
}

export const commitThreadInput = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  submission: LoopInput,
  imageInput: boolean,
  attachmentStore: AttachmentStore['Service'] | undefined,
  control: ThreadControl,
) {
  const { text, delivery, mentions, account, steerRunId } = submission
  const inputId = submission.inputId ?? InputId.make(crypto.randomUUID())
  const events = yield* store.read(threadId)
  const prior = submittedInput(events, inputId)

  if (prior) {
    return yield* repeatedInput(prior, submission, inputId, events)
  }

  if (steerRunId !== undefined && !acceptsInterrupt(events, control, steerRunId)) {
    return yield* new RunChanged()
  }

  const question = projectPendingQuestion(events)

  if (submission.continuation === true) {
    return yield* queueContinuation(store, threadId, inputId, submission, question)
  }

  if (question !== undefined || submission.answer !== undefined) {
    yield* commitAnswer(store, threadId, question, inputId, submission)

    return { inputId, interrupt: false }
  }

  const attachments = yield* resolveSubmission(
    submission,
    imageInput,
    attachmentStore,
    delegatedWorkers(events),
  )

  yield* store.append(threadId, {
    _tag: 'InputQueued',
    inputId,
    text,
    delivery,
    attachments,
    mentions,
    ...(steerRunId !== undefined && { steerRunId }),
    ...(account !== undefined && { account }),
  })

  return { inputId, interrupt: delivery === 'Interrupt' }
})
