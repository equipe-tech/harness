import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { ConfirmedTeam } from './coordination.ts'
import { ThreadId } from './ids.ts'
import { WorktreeOutcome } from './thread-deletion.ts'
import { ThreadLifecycle } from './thread-lifecycle.ts'
import { WorkspaceError } from './workspace-error.ts'

const ArchiveRequest = Schema.Struct({
  id: ThreadId,
  withRevision: Schema.optionalKey(Schema.Boolean),
})

export const ArchiveReceipt = Schema.Struct({ revision: Schema.Natural, worktree: WorktreeOutcome })

export const ArchiveThread = Rpc.make('ArchiveThread', {
  payload: ArchiveRequest,
  success: ArchiveReceipt,
  error: WorkspaceError,
})

export const ArchiveCompletedThread = Rpc.make('ArchiveCompletedThread', {
  payload: Schema.Struct({ id: ThreadId, completedRevision: ThreadLifecycle.fields.revision }),
  success: ArchiveReceipt,
  error: WorkspaceError,
}).annotate(Rpc.ParseOptions, { onExcessProperty: 'error' })

export const UnarchiveThread = Rpc.make('UnarchiveThread', {
  payload: Schema.Struct({
    ...ArchiveRequest.fields,
    confirmsTeam: Schema.optionalKey(ConfirmedTeam),
  }),
  success: Schema.Natural,
  error: WorkspaceError,
})
