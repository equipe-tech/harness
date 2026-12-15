import { ProviderUsage } from '@harness/contracts/provider-account'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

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
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return () => client.GetProviderUsage(undefined).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export const providerUsageQueries = { usage: { query: GetProviderUsage, args: () => ({}) } }
