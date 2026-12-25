import { FolderPath, ProjectNamingSettings } from '@harness/contracts/project-folders'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Query } from 'effect/ui'

import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class GetProjectNamingSettings extends Query.Service<GetProjectNamingSettings>()(
  'projects/GetProjectNamingSettings',
  {
    args: { project: FolderPath },
    success: ProjectNamingSettings,
    error: WorkspaceError,
    staleTime: '5 seconds',
  },
) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.GetProjectNamingSettings))
}
