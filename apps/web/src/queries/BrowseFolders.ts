import { ProjectFolder, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'
import { ProjectsTag } from './GetWorkspace.ts'

export class BrowseFolders extends Query.Service<BrowseFolders>()('workspace/BrowseFolders', {
  args: { path: Schema.String },
  success: Schema.Array(ProjectFolder),
  error: WorkspaceError,
  staleTime: '5 seconds',
  tags: [ProjectsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return ({ path }) => client.BrowseFolders({ path }).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
