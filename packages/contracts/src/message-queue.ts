import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { ThreadId } from './ids.ts'
import { QueuePlace } from './queue-place.ts'
import { inputContent, SubmitThreadInput } from './thread-input.ts'
import { WorkspaceError } from './workspace-error.ts'

const QueueChange = Schema.Union([
  Schema.TaggedStruct('Edit', {
    version: QueuePlace.fields.version,
    text: SubmitThreadInput.fields.text,
    attachmentIds: SubmitThreadInput.fields.attachmentIds,
    mentions: SubmitThreadInput.fields.mentions,
    send: Schema.optionalKey(Schema.Literal(true)),
  }).check(inputContent),
  Schema.TaggedStruct('Move', { before: Schema.NullOr(QueuePlace.fields.item) }),
  Schema.TaggedStruct('Remove', {}),
  Schema.TaggedStruct('Send', {}),
])

export const ChangeQueuedMessage = Schema.Struct({
  id: ThreadId,
  item: QueuePlace.fields.item,
  inputId: SubmitThreadInput.fields.inputId,
  change: QueueChange,
})

export type ChangeQueuedMessage = typeof ChangeQueuedMessage.Type

export const QueueOutcome = Schema.Literals(['Changed', 'Gone', 'Edited', 'QuestionOpen'])

export type QueueOutcome = typeof QueueOutcome.Type

export const messageQueueRpcs = [
  Rpc.make('CancelThreadInput', {
    payload: { id: ThreadId, inputId: SubmitThreadInput.fields.inputId },
    error: WorkspaceError,
  }),
  Rpc.make('ChangeQueuedMessage', {
    payload: ChangeQueuedMessage,
    success: QueueOutcome,
    error: WorkspaceError,
  }),
] as const
