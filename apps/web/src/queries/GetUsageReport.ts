import { UsageReport, UsageRequest } from '@harness/contracts/usage-report'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import { Query } from 'effect/ui'

import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class GetUsageReport extends Query.Service<GetUsageReport>()('settings/GetUsageReport', {
  args: UsageRequest.fields,
  success: UsageReport,
  error: WorkspaceError,
  staleTime: '15 seconds',
  refetchInterval: (result) =>
    AsyncResult.isSuccess(result) && result.value.indexing ? '1 second' : '1 minute',
}) {
  static readonly layer = this.toLayer(
    workspaceCall((client) => (request: UsageRequest) => client.GetUsageReport(request)),
  )
}
