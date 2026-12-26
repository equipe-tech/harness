import { WorkerLimit } from '@harness/contracts/worker-limit'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { requireServerSupport, WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'

export class GetWorkerLimit extends Query.Service<GetWorkerLimit>()('settings/GetWorkerLimit', {
  args: {},
  success: WorkerLimit,
  error: WorkspaceError,
  staleTime: '5 seconds',
  refetchInterval: '5 seconds',
}) {
  static readonly layer = this.toLayer(
    Effect.map(WorkspaceClient, (client) => () => requireServerSupport(client.GetWorkerLimit())),
  )
}
