import { ObserverReport, ObserverRequest } from '@harness/contracts/observer-report'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import { Query } from 'effect/ui'

import { requireServerSupport, workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class GetObserverReport extends Query.Service<GetObserverReport>()(
  'workspace/GetObserverReport',
  {
    args: ObserverRequest.fields,
    success: ObserverReport,
    error: WorkspaceError,
    staleTime: '15 seconds',
    refetchInterval: (result) =>
      AsyncResult.isSuccess(result) && result.value.indexing ? '1 second' : '1 minute',
  },
) {
  static readonly layer = this.toLayer(
    workspaceCall(
      (client) => (request: ObserverRequest) =>
        requireServerSupport(client.GetObserverReport(request)),
    ),
  )
}
