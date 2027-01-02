import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { attachmentCountLimit } from '@harness/contracts/input-attachment'
import type { AttachmentId } from '@harness/contracts/input-attachment'
import { mentionsFit, sameMentions } from '@harness/contracts/mention'
import type { Mention, SubmittedMention } from '@harness/contracts/mention'
import { fitsQuestions, QuestionReply, replyText } from '@harness/contracts/question'
import type { QueuePlace } from '@harness/contracts/queue-place'
import type { RoomId } from '@harness/contracts/room'
import { ThreadOrigin } from '@harness/contracts/thread-event'
import type { Delivery, ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { Context, Data, Effect, Schema } from 'effect'

import { AttachmentError } from './attachment-store.ts'
import type { AttachmentStore } from './attachment-store.ts'
import type { CoordinationGuard } from './coordination-append.ts'
import { lastQueuePosition } from './queued-messages.ts'
import { savedAuthority } from './run-authority.ts'
import { isQueueHeld, queuedMessages, submittedInput } from './thread-projections.ts'
import { delegatedWorkers, projectPendingQuestion, projectThreadRun } from './thread-status.ts'
import type { PendingQuestion } from './thread-status.ts'
import { ThreadStoreError } from './thread-store-error.ts'
import type { ThreadStore } from './thread-store.ts'

export type { CoordinationGuard }

class AgentInputDenied extends ThreadStoreError {}

export const isAgentInputDenied = Schema.is(Schema.instanceOf(AgentInputDenied))

export const AgentInputGuard = Context.Reference<
  | {
      readonly inputIds: ReadonlyArray<InputId>
      readonly guard: CoordinationGuard
    }
  | undefined
>('@harness/agent-loop/AgentInputGuard', { defaultValue: () => undefined })

export const appendInput = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  batch: ReadonlyArray<ThreadEventData>,
) {
  const first = batch[0]
  const admission = yield* AgentInputGuard

  const guarded =
    admission &&
    first &&
    (first._tag === 'InputAccepted' || first._tag === 'InputQueued') &&
    admission.inputIds.includes(first.inputId)

  const saved = yield* store.appendBatch(
    threadId,
    batch,
    undefined,
    guarded ? admission.guard : undefined,
  )

  if (guarded && saved.length === 0) {
    return yield* new AgentInputDenied({ operation: 'append', cause: 'Unauthorized' })
  }

  return saved
})

class InputIdConflict extends Data.TaggedError('InputIdConflict')<{
  readonly inputId: InputId
}> {}

class AnswerRejected extends Data.TaggedError('AnswerRejected')<{
  readonly reason: 'QuestionClosed' | 'InvalidAnswer'
}> {}

export class InvalidMentions extends Data.TaggedError('InvalidMentions') {}

class ContinuationRejected extends Data.TaggedError('ContinuationRejected') {}

class DeferredInputRefused extends Data.TaggedError('DeferredInputRefused')<{
  readonly reason: 'QuestionOpen' | 'Stopped' | 'DeliveryChanged'
}> {}

export type InputRejection =
  | InputIdConflict
  | AnswerRejected
  | AttachmentError
  | InvalidMentions
  | ContinuationRejected
  | DeferredInputRefused

type QuestionAnswerInput = NonNullable<SubmitThreadInput['answer']>

export type Submission = {
  readonly text: string
  readonly attachmentIds: ReadonlyArray<AttachmentId>
  readonly mentions: ReadonlyArray<SubmittedMention>
  readonly answer?: QuestionAnswerInput | undefined
  readonly continuation?: boolean | undefined
  readonly model?: string | undefined
  readonly origin?: ThreadOrigin | undefined
  readonly mayCoordinate?: boolean | undefined
  readonly deferred?: { readonly requestedAt: number; readonly room: RoomId } | undefined
}

export type ThreadSubmission = Submission & {
  readonly mentions: ReadonlyArray<Mention>
  readonly inputId: InputId | undefined
  readonly delivery: Delivery
  readonly account: string | undefined
}

export const makeSubmit =
  (
    commit: (
      threadId: ThreadId,
      submission: ThreadSubmission,
    ) => Effect.Effect<InputId, ThreadStoreError | InputRejection>,
  ) =>
  (
    threadId: ThreadId,
    text: string,
    delivery: Delivery,
    inputId?: InputId,
    attachmentIds: ReadonlyArray<AttachmentId> = [],
    account?: string,
    answer?: QuestionAnswerInput,
    mentions: ReadonlyArray<Mention> = [],
    origin?: ThreadOrigin,
    mayCoordinate?: boolean,
    deferred?: Submission['deferred'],
  ) =>
    commit(threadId, {
      text,
      delivery,
      inputId,
      attachmentIds,
      mentions,
      account,
      answer,
      origin,
      mayCoordinate,
      deferred,
    })

export const sameAttachmentIds = (
  left: ReadonlyArray<AttachmentId> = [],
  right: ReadonlyArray<AttachmentId> = [],
) => left.length === right.length && left.every((id, index) => id === right[index])

const sameReply = Schema.toEquivalence(QuestionReply)
const sameOrigin = Schema.toEquivalence(Schema.UndefinedOr(ThreadOrigin))

export const sameAnswer = (
  left: QuestionAnswerInput | undefined,
  right: QuestionAnswerInput | undefined,
) =>
  left === undefined || right === undefined
    ? left === right
    : left.toolCallId === right.toolCallId && sameReply(left.reply, right.reply)

const savedSubmission = (prior: NonNullable<ReturnType<typeof submittedInput>>): Submission =>
  prior._tag === 'InputQueued'
    ? {
        text: prior.text,
        origin: prior.origin,
        attachmentIds: prior.attachments.map(({ id }) => id),
        mentions: prior.mentions,
        continuation: prior.continuation,
      }
    : {
        text: prior.text,
        attachmentIds: [],
        mentions: [],
        answer: prior.reply && { toolCallId: prior.toolCallId, reply: prior.reply },
      }

export const matchInput = (
  prior: NonNullable<ReturnType<typeof submittedInput>>,
  submission: Submission,
) => {
  const saved = savedSubmission(prior)

  return (
    saved.text === submission.text &&
    sameOrigin(saved.origin, submission.origin) &&
    (saved.continuation === true) === (submission.continuation === true) &&
    sameAttachmentIds(saved.attachmentIds, submission.attachmentIds) &&
    sameMentions(saved.mentions, submission.mentions) &&
    sameAnswer(saved.answer, submission.answer)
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

export const availableWorkers = (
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

const commitAgentInput = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  inputId: InputId,
  origin: ThreadOrigin,
  { text, mentions, answer, attachmentIds, account, mayCoordinate }: ThreadSubmission,
) {
  if (mentions.length > 0) {
    return yield* new InvalidMentions()
  }

  if (answer !== undefined) {
    return yield* new AnswerRejected({ reason: 'InvalidAnswer' })
  }

  yield* validateInputAttachments(attachmentIds.length, false)

  yield* appendInput(store, threadId, [
    {
      _tag: 'InputQueued',
      inputId,
      origin,
      text,
      delivery: 'FollowUp',
      attachments: [],
      mentions: [],
      ...(account !== undefined && { account }),
      ...(mayCoordinate && { mayCoordinate }),
    },
  ])

  return { inputId, interrupt: false }
})

const commitContinuation = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  inputId: InputId,
  events: ReadonlyArray<ThreadEvent>,
  { delivery, model }: ThreadSubmission,
) {
  yield* store.append(threadId, {
    _tag: 'InputQueued',
    inputId,
    text: '',
    delivery,
    attachments: [],
    mentions: [],
    continuation: true,
    ...(model && { model }),
    ...savedAuthority(events, [projectThreadRun(events).lastRunId]),
  })

  return { inputId, interrupt: delivery === 'Interrupt' }
})

const repeatSubmission = (
  prior: NonNullable<ReturnType<typeof submittedInput>>,
  submission: Submission,
) =>
  matchInput(prior, submission)
    ? Effect.succeed({ inputId: prior.inputId, interrupt: false })
    : Effect.fail(new InputIdConflict({ inputId: prior.inputId }))

const deferredAppend = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  question: PendingQuestion | undefined,
  { room, requestedAt }: NonNullable<Submission['deferred']>,
) {
  if (question !== undefined) {
    return yield* new DeferredInputRefused({ reason: 'QuestionOpen' })
  }

  if (yield* store.stoppedSince(threadId, requestedAt)) {
    return yield* new DeferredInputRefused({ reason: 'Stopped' })
  }

  return (thread: ThreadId, event: Extract<ThreadEventData, { _tag: 'InputQueued' }>) =>
    store
      .appendBatch(thread, [event], undefined, {
        room: { room, thread, inputId: event.inputId, requestedAt },
      })
      .pipe(
        Effect.filterOrFail(
          (saved) => saved.length > 0,
          () => new DeferredInputRefused({ reason: 'DeliveryChanged' }),
        ),
      )
})

const queuePlace = (
  events: ReadonlyArray<ThreadEvent>,
  delivery: Delivery,
  inputId: InputId,
): QueuePlace | undefined => {
  const { runId, failure } = projectThreadRun(events)
  const queue = queuedMessages(events)
  const draining = queue.length > 0 && !isQueueHeld(events)

  return delivery === 'FollowUp' && ((runId !== undefined && failure === undefined) || draining)
    ? { item: inputId, version: inputId, position: lastQueuePosition(queue) }
    : undefined
}

const commitMessage = Effect.fnUntraced(function* (
  append: (
    threadId: ThreadId,
    event: Extract<ThreadEventData, { _tag: 'InputQueued' }>,
  ) => Effect.Effect<unknown, ThreadStoreError | DeferredInputRefused>,
  threadId: ThreadId,
  inputId: InputId,
  attachments: Extract<ThreadEventData, { _tag: 'InputQueued' }>['attachments'],
  { text, delivery, mentions, account }: ThreadSubmission,
  queue: QueuePlace | undefined,
) {
  yield* append(threadId, {
    _tag: 'InputQueued',
    inputId,
    text,
    delivery,
    attachments,
    mentions,
    ...(account !== undefined && { account }),
    ...(queue && { queue }),
  })

  return { inputId, interrupt: delivery === 'Interrupt' }
})

export const commitThreadInput = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  submission: ThreadSubmission,
  imageInput: boolean,
  attachmentStore: AttachmentStore['Service'] | undefined,
) {
  const inputId = submission.inputId ?? InputId.make(crypto.randomUUID())
  const events = yield* store.readForRun(threadId, inputId)
  const prior = submittedInput(events, inputId)

  if (prior) {
    return yield* repeatSubmission(prior, submission)
  }

  if (submission.origin) {
    return yield* commitAgentInput(store, threadId, inputId, submission.origin, submission)
  }

  const question = projectPendingQuestion(events)

  const append = submission.deferred
    ? yield* deferredAppend(store, threadId, question, submission.deferred)
    : store.append

  if (submission.continuation === true) {
    return question === undefined
      ? yield* commitContinuation(store, threadId, inputId, events, submission)
      : yield* new ContinuationRejected()
  }

  const queue = queuePlace(events, submission.delivery, inputId)

  if ((question !== undefined && queue === undefined) || submission.answer !== undefined) {
    yield* commitAnswer(store, threadId, question, inputId, submission)

    return { inputId, interrupt: false }
  }

  const attachments = yield* resolveSubmission(
    submission,
    imageInput,
    attachmentStore,
    availableWorkers(submission.mentions, events),
  )

  return yield* commitMessage(append, threadId, inputId, attachments, submission, queue)
})
