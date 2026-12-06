import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { attachmentCountLimit } from '@harness/contracts/input-attachment'
import type { AttachmentId } from '@harness/contracts/input-attachment'
import type { Delivery } from '@harness/contracts/thread-event'
import { Data, Effect } from 'effect'

import { AttachmentError } from './attachment-store.ts'
import type { AttachmentStore } from './attachment-store.ts'
import { submittedInput } from './thread-projections.ts'
import { projectPendingQuestion } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'

export class InputIdConflict extends Data.TaggedError('InputIdConflict')<{
  readonly inputId: InputId
}> {}

export const sameAttachmentIds = (
  left: ReadonlyArray<AttachmentId> = [],
  right: ReadonlyArray<AttachmentId> = [],
) => left.length === right.length && left.every((id, index) => id === right[index])

export const matchInput = (
  prior: NonNullable<ReturnType<typeof submittedInput>>,
  text: string,
  ids: ReadonlyArray<AttachmentId>,
) =>
  prior.text === text &&
  sameAttachmentIds(prior._tag === 'InputQueued' ? prior.attachments.map(({ id }) => id) : [], ids)

export const validateInputAttachments = Effect.fnUntraced(function* (
  count: number,
  imageInput: boolean,
) {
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
) {
  const inputId = requestedId ?? InputId.make(crypto.randomUUID())
  const events = yield* store.read(threadId)
  const prior = submittedInput(events, inputId)

  if (prior) {
    if (!matchInput(prior, text, attachmentIds)) {
      return yield* new InputIdConflict({ inputId })
    }

    return { inputId, interrupt: false }
  }

  const question = projectPendingQuestion(events)

  if (question) {
    if (attachmentIds.length > 0) {
      return yield* new AttachmentError({ reason: 'QuestionAttachmentsUnsupported' })
    }

    const { runId, toolCallId } = question

    yield* store.appendBatch(threadId, [
      { _tag: 'QuestionAnswered', runId, toolCallId, inputId, text },
      {
        _tag: 'ToolCallFinished',
        runId,
        toolCallId,
        outcome: { _tag: 'Completed', content: text },
      },
    ])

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
