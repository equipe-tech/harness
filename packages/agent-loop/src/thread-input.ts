import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { attachmentCountLimit } from '@harness/contracts/input-attachment'
import type { AttachmentId } from '@harness/contracts/input-attachment'
import { mentionsFit, sameMentions } from '@harness/contracts/mention'
import type { Mention, SubmittedMention } from '@harness/contracts/mention'
import { QuestionReply } from '@harness/contracts/question'
import type { RoomId } from '@harness/contracts/room'
import { ThreadOrigin } from '@harness/contracts/thread-event'
import type { Delivery, ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { Context, Data, Effect, Schema } from 'effect'

import { AttachmentError } from './attachment-store.ts'
import type { AttachmentStore } from './attachment-store.ts'
import { boardDispatchReceipt, indirectInput } from './board-continuation.ts'
import type { CoordinationGuard } from './coordination-append.ts'
import { AnswerRejected, commitAnswer } from './question-answer.ts'
import { savedAuthority } from './run-authority.ts'
import { admitBoardWake } from './run-start.ts'
import { pendingBoardWait } from './thread-coordination.ts'
import type { ThreadCoordination } from './thread-coordination.ts'
import { pendingInput, submittedInput } from './thread-projections.ts'
import {
  delegatedWorkers,
  ordinaryQuestionId,
  projectPendingQuestion,
  projectThreadRun,
  teamQuestionId,
} from './thread-status.ts'
import type { PendingQuestion, TeamPlanning } from './thread-status.ts'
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

export class InvalidMentions extends Data.TaggedError('InvalidMentions') {}

class ContinuationRejected extends Data.TaggedError('ContinuationRejected') {}

class DeferredInputRefused extends Data.TaggedError('DeferredInputRefused')<{
  readonly reason: 'QuestionOpen' | 'Stopped' | 'DeliveryChanged' | 'BoardWait'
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

type ThreadSubmission = Submission & {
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

const savedSubmission = (
  threadId: ThreadId,
  prior: NonNullable<ReturnType<typeof submittedInput>>,
): Submission =>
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
        answer: prior.reply && {
          toolCallId:
            prior.teamQuestionSequence === undefined
              ? ordinaryQuestionId(prior.toolCallId)
              : teamQuestionId(threadId, prior.teamQuestionSequence),
          reply: prior.reply,
        },
      }

export const matchInput = (
  threadId: ThreadId,
  prior: NonNullable<ReturnType<typeof submittedInput>>,
  submission: Submission,
) => {
  const saved = savedSubmission(threadId, prior)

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

const acceptsBoardNote = (
  wake: NonNullable<ReturnType<typeof boardDispatchReceipt>>,
  delivery: Delivery,
  inputId: InputId,
) => !wake.accepted && !wake.checkpoint && delivery === 'Interrupt' && !indirectInput({ inputId })

const commitContinuation = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  inputId: InputId,
  events: ReadonlyArray<ThreadEvent>,
  { delivery, model }: ThreadSubmission,
  coordination: ThreadCoordination['Service'] | undefined,
) {
  const { runId, lastRunId } = projectThreadRun(events)
  const wake = runId && boardDispatchReceipt(events, runId)

  if (
    pendingBoardWait(events) ||
    (wake &&
      (!acceptsBoardNote(wake, delivery, inputId) ||
        pendingInput(events).length ||
        !(yield* admitBoardWake(coordination, threadId, events, runId))))
  ) {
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
    ...savedAuthority(events, [lastRunId]),
  })

  return { inputId, interrupt: delivery === 'Interrupt' }
})

const repeatSubmission = (
  threadId: ThreadId,
  prior: NonNullable<ReturnType<typeof submittedInput>>,
  submission: Submission,
) =>
  matchInput(threadId, prior, submission)
    ? Effect.succeed({ inputId: prior.inputId, interrupt: false })
    : Effect.fail(new InputIdConflict({ inputId: prior.inputId }))

const deferredAppend = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  question: PendingQuestion | undefined,
  { room, requestedAt }: NonNullable<Submission['deferred']>,
  events: ReadonlyArray<ThreadEvent>,
) {
  const { runId } = projectThreadRun(events)

  if (pendingBoardWait(events) || (runId && boardDispatchReceipt(events, runId))) {
    return yield* new DeferredInputRefused({ reason: 'BoardWait' })
  }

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

export const commitThreadInput = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  submission: ThreadSubmission,
  imageInput: boolean,
  attachmentStore: AttachmentStore['Service'] | undefined,
  planning: TeamPlanning,
  coordination?: ThreadCoordination['Service'],
) {
  const { text, delivery, mentions, account } = submission
  const inputId = submission.inputId ?? InputId.make(crypto.randomUUID())
  const events = yield* store.readForRun(threadId, inputId)
  const prior = submittedInput(events, inputId)

  if (prior) {
    return yield* repeatSubmission(threadId, prior, submission)
  }

  if (submission.origin) {
    return yield* commitAgentInput(store, threadId, inputId, submission.origin, submission)
  }

  const question = projectPendingQuestion(events)

  const append = submission.deferred
    ? yield* deferredAppend(store, threadId, question, submission.deferred, events)
    : store.append

  if (submission.continuation === true) {
    return question === undefined
      ? yield* commitContinuation(store, threadId, inputId, events, submission, coordination)
      : yield* new ContinuationRejected()
  }

  if (question !== undefined || submission.answer !== undefined) {
    yield* commitAnswer(store, threadId, events, question, inputId, submission, planning)

    return { inputId, interrupt: false }
  }

  const attachments = yield* resolveSubmission(
    submission,
    imageInput,
    attachmentStore,
    availableWorkers(mentions, events),
  )

  yield* append(threadId, {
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
