import { FolderPath } from '@harness/contracts/project-folders'
import { ProjectTarget, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export class InspectProjectTarget extends Query.Service<InspectProjectTarget>()(
  'projects/InspectProjectTarget',
  {
    args: { path: FolderPath, attempt: Schema.Natural },
    success: ProjectTarget,
    error: WorkspaceError,
    staleTime: 0,
    idleTimeToLive: 0,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return ({ path }) =>
        client.InspectProjectTarget({ path }).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
