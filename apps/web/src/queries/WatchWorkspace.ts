import { Workspace, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceWatch } from '../workspace/services/WorkspaceClient.ts'

export class WatchWorkspace extends Query.StreamService<WatchWorkspace>()(
  'workspace/WatchWorkspace',
  { success: Workspace, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(Effect.map(WorkspaceWatch, (stream) => () => stream))
}
