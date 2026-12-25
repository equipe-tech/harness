import { ProviderUsage } from '@harness/contracts/provider-account'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Query } from 'effect/ui'

import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class GetProviderUsage extends Query.Service<GetProviderUsage>()(
  'settings/GetProviderUsage',
  {
    args: {},
    success: ProviderUsage,
    error: WorkspaceError,
    staleTime: '5 seconds',
    refetchInterval: '1 minute',
  },
) {
  static readonly layer = this.toLayer(
    workspaceCall((client) => () => client.GetProviderUsage(undefined)),
  )
}

export const providerUsageQueries = { usage: { query: GetProviderUsage, args: () => ({}) } }
