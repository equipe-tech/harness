import { GitHubPreview, GitHubTarget } from '@harness/contracts/github-links'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Query } from 'effect/ui'

import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class GetGitHubPreview extends Query.Service<GetGitHubPreview>()(
  'workspace/GetGitHubPreview',
  {
    args: GitHubTarget,
    success: GitHubPreview,
    error: WorkspaceError,
    staleTime: '1 minute',
    idleTimeToLive: '1 minute',
  },
) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.GetGitHubPreview))
}
