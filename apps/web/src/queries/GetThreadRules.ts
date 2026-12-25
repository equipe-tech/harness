import { ThreadRules } from '@harness/contracts/thread-lifecycle'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Query } from 'effect/ui'

import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class GetThreadRules extends Query.Service<GetThreadRules>()('settings/GetThreadRules', {
  success: ThreadRules,
  error: WorkspaceError,
  staleTime: '5 seconds',
  refetchInterval: '5 seconds',
}) {
  static readonly layer = this.toLayer(workspaceCall((client) => () => client.GetThreadRules()))
}
