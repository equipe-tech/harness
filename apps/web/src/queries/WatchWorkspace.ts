import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { WatchedWorkspace, WorkspaceWatch } from '../workspace/services/WorkspaceClient.ts'

export class WatchWorkspace extends Query.StreamService<WatchWorkspace>()(
  'workspace/WatchWorkspace',
  { success: WatchedWorkspace, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(Effect.map(WorkspaceWatch, (stream) => () => stream))
}
