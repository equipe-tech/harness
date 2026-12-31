import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { ThreadId } from './ids.ts'
import { ThreadSequence } from './thread-event.ts'
import { WorkspaceError } from './workspace-error.ts'

export const ThreadAlertPreviewKey = Schema.Struct({
  id: ThreadId,
  kind: Schema.Literals(['Done', 'Waiting']),
  sequence: ThreadSequence,
})

export type ThreadAlertPreviewKey = typeof ThreadAlertPreviewKey.Type

export const threadAlertPreviewLimit = 16

export const ThreadAlertPreviewKeys = Schema.Array(ThreadAlertPreviewKey).check(
  Schema.isMaxLength(threadAlertPreviewLimit),
)

export const ThreadAlertPreview = Schema.Struct({
  ...ThreadAlertPreviewKey.fields,
  text: Schema.NullOr(Schema.String),
})

export type ThreadAlertPreview = typeof ThreadAlertPreview.Type

export const GetThreadAlertPreviews = Rpc.make('GetThreadAlertPreviews', {
  payload: { keys: ThreadAlertPreviewKeys },
  success: Schema.Array(ThreadAlertPreview),
  error: WorkspaceError,
})
