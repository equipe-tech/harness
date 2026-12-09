import { GitHubOrganizations } from '@harness/contracts/project-creation'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import { ConnectionsTag } from '../settings/github-connection.ts'
import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export class ListGitHubOrganizations extends Query.Service<ListGitHubOrganizations>()(
  'projects/ListGitHubOrganizations',
  {
    args: { login: Schema.String },
    success: GitHubOrganizations,
    error: WorkspaceError,
    staleTime: '5 minutes',
    tags: [ConnectionsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return () => client.ListGitHubOrganizations().pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
