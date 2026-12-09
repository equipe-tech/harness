import { Schema } from 'effect'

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
  workers: Schema.Natural,
  worktree: Schema.NullOr(
    Schema.Struct({
      path: Schema.NonEmptyString,
      state: Schema.Literals(['Removable', 'Shared', 'Unavailable']),
      losses: Schema.Array(WorktreeLoss),
    }),
  ),
})

export type ThreadDeletion = typeof ThreadDeletion.Type
