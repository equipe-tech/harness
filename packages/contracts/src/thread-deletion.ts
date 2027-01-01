import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { RoomId, ThreadId } from './ids.ts'
import { WorkspaceError } from './workspace-error.ts'

export const WorktreeOutcome = Schema.TaggedUnion({
  None: {},
  Removed: { path: Schema.NonEmptyString },
  Kept: {
    path: Schema.NonEmptyString,
    reason: Schema.Literals(['Shared', 'UncommittedChanges', 'UnreachableCommits', 'Unavailable']),
  },
})

export type WorktreeOutcome = typeof WorktreeOutcome.Type

export const WorktreeLoss = Schema.Literals(['UncommittedChanges', 'UnreachableCommits'])

export const ThreadDeletion = Schema.Struct({
  revision: Schema.NonEmptyString,
  workers: Schema.Natural,
  sideChats: Schema.optionalKey(Schema.Natural),
  room: Schema.optionalKey(
    Schema.Struct({ id: RoomId, name: Schema.String, posts: Schema.Natural }),
  ),
  worktree: Schema.NullOr(
    Schema.Struct({
      path: Schema.NonEmptyString,
      state: Schema.Literals(['Removable', 'Shared', 'Unavailable']),
      losses: Schema.Array(WorktreeLoss),
      changes: Schema.optionalKey(
        Schema.Struct({
          paths: Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(5)),
          remaining: Schema.Natural,
        }),
      ),
    }),
  ),
})

export type ThreadDeletion = typeof ThreadDeletion.Type

export const deletionRpcs = [
  Rpc.make('GetThreadDeletion', {
    payload: { id: ThreadId },
    success: ThreadDeletion,
    error: WorkspaceError,
  }),
  Rpc.make('DeleteThread', {
    payload: { id: ThreadId, confirmed: ThreadDeletion },
    success: WorktreeOutcome,
    error: WorkspaceError,
  }),
]
