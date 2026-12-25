import { GitHubOrganizations } from '@harness/contracts/project-creation'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Query } from 'effect/ui'

import { ConnectionsTag } from '../settings/github-connection.ts'
import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class ListGitHubOrganizations extends Query.Service<ListGitHubOrganizations>()(
  'projects/ListGitHubOrganizations',
  {
    args: { login: Schema.NonEmptyString },
    success: GitHubOrganizations,
    error: WorkspaceError,
    staleTime: '5 minutes',
    idleTimeToLive: '15 minutes',
    tags: [ConnectionsTag],
  },
) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.ListGitHubOrganizations))
}
