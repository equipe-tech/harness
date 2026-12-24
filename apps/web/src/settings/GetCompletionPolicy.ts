import { CompletionSettings } from '@harness/contracts/thread-lifecycle'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export class GetCompletionPolicy extends Query.Service<GetCompletionPolicy>()(
  'settings/GetCompletionPolicy',
  {
    args: { project: CompletionSettings.fields.project },
    success: CompletionSettings,
    error: WorkspaceError,
    staleTime: 0,
    idleTimeToLive: 0,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (args) => client.GetCompletionPolicy(args).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
