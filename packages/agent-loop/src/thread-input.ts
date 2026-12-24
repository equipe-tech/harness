import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { attachmentCountLimit } from '@harness/contracts/input-attachment'
import type { AttachmentId } from '@harness/contracts/input-attachment'
import { mentionsFit, sameMentions } from '@harness/contracts/mention'
import type { Mention, SubmittedMention } from '@harness/contracts/mention'
import { fitsQuestions, QuestionReply, replyText } from '@harness/contracts/question'
import type { Delivery, ThreadEvent } from '@harness/contracts/thread-event'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { Data, Effect, Option, Schema } from 'effect'

import { AttachmentError } from './attachment-store.ts'
import type { AttachmentStore } from './attachment-store.ts'
import { submittedInput } from './thread-projections.ts'
import { delegatedWorkers, projectPendingQuestion } from './thread-status.ts'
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

export type InputRejection =
  | InputIdConflict
  | AnswerRejected
  | AttachmentError
  | InvalidMentions
  | ContinuationRejected

export type QuestionAnswerInput = NonNullable<SubmitThreadInput['answer']>

export type Submission = {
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

const matchInput = (
  prior: NonNullable<ReturnType<typeof submittedInput>>,
  { text, attachmentIds, mentions, answer, continuation = false }: Submission,
) =>
  prior.text === text &&
  (prior._tag === 'InputQueued' && prior.continuation === true) === continuation &&
  sameAttachmentIds(
    prior._tag === 'InputQueued' ? prior.attachments.map(({ id }) => id) : [],
    attachmentIds,
  ) &&
  sameMentions(prior._tag === 'InputQueued' ? prior.mentions : [], mentions) &&
  sameAnswer(savedAnswer(prior), answer)

export type Receipt = {
  readonly inputId: InputId
  readonly resume: 'Queued' | 'Answer' | undefined
}

const receiptResume = (
  prior: NonNullable<ReturnType<typeof submittedInput>>,
  last: ThreadEvent | undefined,
): Receipt['resume'] => {
  if (prior._tag === 'InputQueued') {
    return last?._tag === 'InputAccepted' ? undefined : 'Queued'
  }

  return last?._tag === 'ToolCallFinished' && last.sequence === prior.sequence + 1
    ? 'Answer'
    : undefined
}

export const inputReceipt = (events: ReadonlyArray<ThreadEvent>, request: SubmitThreadInput) =>
  Effect.gen(function* () {
    const prior = submittedInput(events, request.inputId)

    if (prior === undefined) {
      return Option.none<Receipt>()
    }

    const submission: Submission = {
      text: request.text,
      attachmentIds: request.attachmentIds ?? [],
      mentions: request.mentions ?? [],
      answer: request.answer,
      continuation: request.continuation,
    }

    const last =
      prior._tag === 'InputQueued'
        ? events.find(
            (event) =>
              (event._tag === 'InputAccepted' || event._tag === 'InputWithdrawn') &&
              event.inputId === prior.inputId &&
              event.sequence > prior.sequence,
          )
        : events.at(-1)

    if (
      !matchInput(prior, submission) ||
      (prior._tag === 'InputQueued' && last?._tag === 'InputWithdrawn')
    ) {
      return yield* new InputIdConflict({ inputId: request.inputId })
    }

    return Option.some<Receipt>({ inputId: prior.inputId, resume: receiptResume(prior, last) })
  })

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

const matchesAnswer = ({ questions }: PendingQuestion, answer: QuestionAnswerInput, text: string) =>
  fitsQuestions(questions, answer.reply) && replyText(questions, answer.reply) === text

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

  const { runId, toolCallId } = question

  if (answer !== undefined && !matchesAnswer(question, answer, text)) {
    return yield* new AnswerRejected({ reason: 'InvalidAnswer' })
  }

  const saved = yield* store.appendBatch(
    threadId,
    [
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
    ],
    undefined,
    runId,
  )

  if (saved.length === 0) {
    return yield* new AnswerRejected({ reason: 'QuestionClosed' })
  }
})

const availableWorkers = (
  mentions: ReadonlyArray<SubmittedMention>,
  events: ReadonlyArray<ThreadEvent>,
) => (mentions.some(({ target }) => target._tag === 'Worker') ? delegatedWorkers(events) : [])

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

export const commitThreadInput = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  submission: Submission & {
    readonly mentions: ReadonlyArray<Mention>
    readonly inputId: InputId | undefined
    readonly delivery: Delivery
    readonly account: string | undefined
  },
  imageInput: boolean,
  attachmentStore: AttachmentStore['Service'] | undefined,
  stage: boolean,
) {
  const { text, delivery, mentions, account } = submission
  const inputId = submission.inputId ?? InputId.make(crypto.randomUUID())
  const events = yield* store.readForRun(threadId, inputId)
  const prior = submittedInput(events, inputId)

  if (prior) {
    if (!matchInput(prior, submission)) {
      return yield* new InputIdConflict({ inputId })
    }

    return { inputId, interrupt: false }
  }

  const queue = (event: Parameters<typeof store.append>[1]) =>
    stage ? store.stage(threadId, [event]) : store.append(threadId, event)

  const question = projectPendingQuestion(events)

  if (submission.continuation === true) {
    if (question !== undefined) {
      return yield* new ContinuationRejected()
    }

    yield* queue({
      _tag: 'InputQueued',
      inputId,
      text: '',
      delivery,
      attachments: [],
      mentions: [],
      continuation: true,
      ...(submission.model && { model: submission.model }),
    })

    return { inputId, interrupt: delivery === 'Interrupt' }
  }

  if (question !== undefined || submission.answer !== undefined) {
    yield* commitAnswer(store, threadId, question, inputId, submission)

    return { inputId, interrupt: false }
  }

  const attachments = yield* resolveSubmission(
    submission,
    imageInput,
    attachmentStore,
    availableWorkers(mentions, events),
  )

  yield* queue({
    _tag: 'InputQueued',
    inputId,
    text,
    delivery,
    attachments,
    mentions,
    ...(account !== undefined && { account }),
  })

  return { inputId, interrupt: delivery === 'Interrupt' }
})
