import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError, WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { WorkspaceClient, workspaceFailure } from '../services/WorkspaceClient.ts'

export class ArchiveThread extends Command.Service<ArchiveThread>()('workspace/ArchiveThread', {
  args: { id: ThreadId },
  success: WorktreeOutcome,
  error: WorkspaceError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.ArchiveThread(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export class UnarchiveThread extends Command.Service<UnarchiveThread>()(
  'workspace/UnarchiveThread',
  { args: { id: ThreadId }, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.UnarchiveThread(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export const ArchiveChange = Schema.Struct({
  sending: Schema.Boolean,
  worktree: Schema.NullOr(WorktreeOutcome),
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

export type ArchiveChange = typeof ArchiveChange.Type

export const idleArchiveChange: ArchiveChange = { sending: false, worktree: null, error: null }

export const changedArchive = (
  archives: Readonly<Record<string, ArchiveChange>>,
  id: ThreadId,
  change: Partial<ArchiveChange>,
) => ({ ...archives, [id]: { ...(archives[id] ?? idleArchiveChange), ...change } })

export const withoutArchiveError = (
  archives: Readonly<Record<string, ArchiveChange>>,
  id: ThreadId,
) =>
  (archives[id]?.error ?? null) === null ? archives : changedArchive(archives, id, { error: null })

const keptCopy: Record<Extract<WorktreeOutcome, { _tag: 'Kept' }>['reason'], string> = {
  Shared: 'Its worktree stayed because another thread was using it.',
  UncommittedChanges: 'Its worktree stayed because it had uncommitted changes.',
  UnreachableCommits: 'Its worktree stayed because it had commits that no branch held.',
  Unavailable: 'Harness could not remove its worktree.',
}

const worktreeCopy = (worktree: WorktreeOutcome | null) => {
  switch (worktree?._tag) {
    case 'Removed':
      return 'Harness removed its worktree and restores it when you send a message.'
    case 'Kept':
      return keptCopy[worktree.reason]
    default:
      return undefined
  }
}

export const threadChangeFailureText = (
  reason: WorkspaceError['reason'],
  change: 'archive' | 'delete',
) => {
  switch (reason) {
    case 'OpenRun':
      return `Stop the run before you ${change} this thread.`
    case 'DeletionChanged':
      return 'This thread changed. Review it and confirm again.'
    case 'Busy':
      return 'This thread is busy. Try again in a moment.'
    case 'Unauthorized':
      return 'Unlock Harness again to change this thread.'
    case 'ReadOnly':
      return 'This workspace is read-only.'
    default:
      return 'Could not change this thread. Try again.'
  }
}

export const archivedNotice = <M>(h: Html.H<M>, change: ArchiveChange) => {
  const detail = worktreeCopy(change.worktree)

  return h.div
    .class('composer-notice archived-notice')
    .attr('role', 'status')
    .children(
      h.strong('This thread is archived.'),
      ' Send a message to unarchive it.',
      detail !== undefined && ` ${detail}`,
    )
}
