import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { Mention } from '@harness/contracts/mention'
import type { ChangeQueuedMessage, QueueOutcome } from '@harness/contracts/message-queue'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Struct } from 'effect'

import type { AttachmentStore } from './attachment-store.ts'
import { movedQueue } from './queued-messages.ts'
import type { QueuedMessage } from './queued-messages.ts'
import { availableWorkers, resolveSubmission } from './thread-input.ts'
import { queuedMessages, submittedInput } from './thread-projections.ts'
import { projectPendingQuestion } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'

type Change = ChangeQueuedMessage['change']

export type QueueRequest = Pick<ChangeQueuedMessage, 'item' | 'inputId'> & {
  readonly change:
    | Exclude<Change, { readonly _tag: 'Edit' }>
    | (Omit<Extract<Change, { readonly _tag: 'Edit' }>, 'mentions'> & {
        readonly mentions: ReadonlyArray<Mention>
      })
}

type QueueCommit = { readonly outcome: QueueOutcome; readonly interrupt: boolean }

export type QueueChanged = { readonly outcome: QueueOutcome; readonly starts: boolean }

type Requeued = Extract<ThreadEventData, { readonly _tag: 'InputQueued' }>

const refused = (outcome: QueueOutcome): QueueCommit => ({ outcome, interrupt: false })

const replacement = (
  message: QueuedMessage,
  next: Partial<Requeued> & Pick<Requeued, 'inputId'>,
): ReadonlyArray<ThreadEventData> => [
  { ...Struct.omit(message, ['sequence', 'recordedAt']), ...next },
  { _tag: 'InputWithdrawn', inputId: message.inputId, replacedBy: next.inputId },
]

const moved = (
  queue: ReadonlyArray<QueuedMessage>,
  current: QueuedMessage,
  inputId: InputId,
  before: InputId | null,
) => {
  const next = queue.find(({ queue: { item } }) => item === before)

  if (before !== null && next === undefined) {
    return undefined
  }

  return movedQueue(queue, current, next).flatMap(({ message, position }) =>
    replacement(message, {
      inputId: message === current ? inputId : InputId.make(crypto.randomUUID()),
      queue: { ...message.queue, position },
    }),
  )
}

type Edit = Extract<QueueRequest['change'], { readonly _tag: 'Edit' }>

const edited = Effect.fnUntraced(function* (
  events: ReadonlyArray<ThreadEvent>,
  current: QueuedMessage,
  inputId: InputId,
  { version, text, mentions, attachmentIds = [], send }: Edit,
  attachmentStore: AttachmentStore['Service'] | undefined,
) {
  if (version !== current.queue.version) {
    return 'Edited' as const
  }

  const attachments = yield* resolveSubmission(
    { text, mentions, attachmentIds },
    true,
    attachmentStore,
    availableWorkers(mentions, events),
  )

  return replacement(current, {
    inputId,
    text,
    mentions,
    attachments,
    delivery: send ? 'Interrupt' : 'FollowUp',
    queue: { ...current.queue, version: inputId },
  })
})

const sends = (change: QueueRequest['change']) =>
  change._tag === 'Send' || (change._tag === 'Edit' && change.send === true)

const changeEvents = (
  events: ReadonlyArray<ThreadEvent>,
  { item, inputId, change }: QueueRequest,
  attachmentStore: AttachmentStore['Service'] | undefined,
): Effect.Effect<
  ReadonlyArray<ThreadEventData> | Exclude<QueueOutcome, 'Changed'>,
  Effect.Error<ReturnType<typeof edited>>
> => {
  const queue = queuedMessages(events)
  const current = queue.find((message) => message.queue.item === item)

  if (current === undefined) {
    return Effect.succeed('Gone')
  }

  if (sends(change) && projectPendingQuestion(events) !== undefined) {
    return Effect.succeed('QuestionOpen')
  }

  switch (change._tag) {
    case 'Remove':
      return Effect.succeed([{ _tag: 'InputWithdrawn', inputId: current.inputId }])
    case 'Send':
      return Effect.succeed(replacement(current, { inputId, delivery: 'Interrupt' }))
    case 'Move':
      return Effect.succeed(moved(queue, current, inputId, change.before) ?? 'Gone')
    case 'Edit':
      return edited(events, current, inputId, change, attachmentStore)
  }
}

export const commitQueueChange = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  request: QueueRequest,
  attachmentStore: AttachmentStore['Service'] | undefined,
) {
  const events = yield* store.readForRun(threadId, request.inputId)

  if (submittedInput(events, request.inputId)) {
    return refused('Changed')
  }

  const batch = yield* changeEvents(events, request, attachmentStore)

  if (typeof batch === 'string') {
    return refused(batch)
  }

  if (batch.length > 0) {
    yield* store.appendBatch(threadId, batch)
  }

  return { outcome: 'Changed', interrupt: sends(request.change) } satisfies QueueCommit
})
