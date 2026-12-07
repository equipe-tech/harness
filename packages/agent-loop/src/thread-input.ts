import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { attachmentCountLimit } from '@harness/contracts/input-attachment'
import type { AttachmentId } from '@harness/contracts/input-attachment'
import { fitsQuestions, QuestionReply, replyText } from '@harness/contracts/question'
import type { Delivery } from '@harness/contracts/thread-event'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { Data, Effect, Schema } from 'effect'

import { AttachmentError } from './attachment-store.ts'
import type { AttachmentStore } from './attachment-store.ts'
import { submittedInput } from './thread-projections.ts'
import { projectPendingQuestion } from './thread-status.ts'
import type { PendingQuestion } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'

export class InputIdConflict extends Data.TaggedError('InputIdConflict')<{
  readonly inputId: InputId
}> {}

export class AnswerRejected extends Data.TaggedError('AnswerRejected')<{
  readonly reason: 'QuestionClosed' | 'InvalidAnswer'
}> {}

export type QuestionAnswerInput = NonNullable<SubmitThreadInput['answer']>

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

export const matchInput = (
  prior: NonNullable<ReturnType<typeof submittedInput>>,
  text: string,
  ids: ReadonlyArray<AttachmentId>,
  answer?: QuestionAnswerInput,
) =>
  prior.text === text &&
  sameAttachmentIds(
    prior._tag === 'InputQueued' ? prior.attachments.map(({ id }) => id) : [],
    ids,
  ) &&
  sameAnswer(savedAnswer(prior), answer)

const validateInputAttachments = Effect.fnUntraced(function* (count: number, imageInput: boolean) {
  if (count > attachmentCountLimit) {
    return yield* new AttachmentError({ reason: 'TooManyAttachments' })
  }

  if (count > 0 && !imageInput) {
    return yield* new AttachmentError({ reason: 'ImageInputUnsupported' })
  }
})

export const resolveInputAttachments = Effect.fnUntraced(function* (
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
  {
    inputId,
    text,
    attachmentIds,
    answer,
  }: {
    readonly inputId: InputId
    readonly text: string
    readonly attachmentIds: ReadonlyArray<AttachmentId>
    readonly answer: QuestionAnswerInput | undefined
  },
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

export const commitThreadInput = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  text: string,
  delivery: Delivery,
  requestedId: InputId | undefined,
  attachmentIds: ReadonlyArray<AttachmentId>,
  imageInput: boolean,
  attachmentStore: AttachmentStore['Service'] | undefined,
  account?: string,
  answer?: QuestionAnswerInput,
) {
  const inputId = requestedId ?? InputId.make(crypto.randomUUID())
  const events = yield* store.read(threadId)
  const prior = submittedInput(events, inputId)

  if (prior) {
    if (!matchInput(prior, text, attachmentIds, answer)) {
      return yield* new InputIdConflict({ inputId })
    }

    return { inputId, interrupt: false }
  }

  const question = projectPendingQuestion(events)

  if (question !== undefined || answer !== undefined) {
    yield* commitAnswer(store, threadId, question, { inputId, text, attachmentIds, answer })

    return { inputId, interrupt: false }
  }

  const attachments = yield* resolveInputAttachments(attachmentIds, imageInput, attachmentStore)

  yield* store.append(threadId, {
    _tag: 'InputQueued',
    inputId,
    text,
    delivery,
    attachments,
    ...(account !== undefined && { account }),
  })

  return { inputId, interrupt: delivery === 'Interrupt' }
})
