import { FolderPath } from '@harness/contracts/project-folders'
import { ProjectTarget, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { ProjectsTag } from '../workspace/projects-tag.ts'
import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export class InspectProjectTarget extends Query.Service<InspectProjectTarget>()(
  'projects/InspectProjectTarget',
  {
    args: { path: FolderPath },
    success: ProjectTarget,
    error: WorkspaceError,
    staleTime: 0,
    tags: [ProjectsTag],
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
