import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { ThreadId } from './ids.ts'
import { WorktreeOutcome } from './thread-deletion.ts'
import { WorkspaceError } from './workspace-error.ts'

const ArchiveRequest = Schema.Struct({
  id: ThreadId,
  withRevision: Schema.optionalKey(Schema.Boolean),
})

export const ArchiveResult = Schema.Union([
  WorktreeOutcome,
  Schema.Struct({ revision: Schema.Natural, worktree: WorktreeOutcome }),
])

export const UnarchiveResult = Schema.Union([Schema.Natural, Schema.Void])

export const ArchiveThread = Rpc.make('ArchiveThread', {
  payload: ArchiveRequest,
  success: ArchiveResult,
  error: WorkspaceError,
})

export const UnarchiveThread = Rpc.make('UnarchiveThread', {
  payload: ArchiveRequest,
  success: UnarchiveResult,
  error: WorkspaceError,
})
