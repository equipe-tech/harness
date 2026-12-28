import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { ThreadId } from './ids.ts'
import { WorkspaceError } from './workspace-error.ts'

export const threadTitleLimit = 120

export const ThreadTitle = Schema.NonEmptyString.check(
  Schema.isTrimmed(),
  Schema.isMaxLength(threadTitleLimit),
  Schema.isPattern(/^[^\r\n]*$/u),
)

export const ThreadLocation = Schema.Struct({
  path: Schema.NonEmptyString,
  branch: Schema.NullOr(Schema.NonEmptyString),
})

export type ThreadLocation = typeof ThreadLocation.Type

export const organizationRpcs = [
  Rpc.make('RenameThread', {
    payload: { id: ThreadId, title: ThreadTitle },
    error: WorkspaceError,
  }),
  Rpc.make('PinThread', {
    payload: { id: ThreadId, pinned: Schema.Boolean },
    error: WorkspaceError,
  }),
  Rpc.make('MarkThreadUnread', {
    payload: { id: ThreadId },
    error: WorkspaceError,
  }),
  Rpc.make('GetThreadLocation', {
    payload: { id: ThreadId },
    success: ThreadLocation,
    error: WorkspaceError,
  }),
  Rpc.make('RevealThreadFolder', {
    payload: { id: ThreadId },
    error: WorkspaceError,
  }),
] as const
