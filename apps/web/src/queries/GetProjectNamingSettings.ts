import { FolderPath, ProjectNamingSettings } from '@harness/contracts/project-folders'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export class GetProjectNamingSettings extends Query.Service<GetProjectNamingSettings>()(
  'projects/GetProjectNamingSettings',
  {
    args: { project: FolderPath },
    success: ProjectNamingSettings,
    error: WorkspaceError,
    staleTime: '5 seconds',
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (args) => client.GetProjectNamingSettings(args).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
