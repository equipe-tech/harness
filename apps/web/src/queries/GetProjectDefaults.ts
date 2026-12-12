import { ProjectDefaults, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export class GetProjectDefaults extends Query.Service<GetProjectDefaults>()(
  'projects/GetProjectDefaults',
  {
    args: {},
    success: ProjectDefaults,
    error: WorkspaceError,
    staleTime: '1 minute',
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return () => client.GetProjectDefaults().pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
