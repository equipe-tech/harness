import { GitHubRepositoryList, GitHubRepositoryQuery } from '@harness/contracts/github-repositories'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { ConnectionsTag } from '../settings/github-connection.ts'
import { ProjectsTag } from '../workspace/projects-tag.ts'
import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export class ListGitHubRepositories extends Query.Service<ListGitHubRepositories>()(
  'projects/ListGitHubRepositories',
  {
    args: GitHubRepositoryQuery.fields,
    success: GitHubRepositoryList,
    error: WorkspaceError,
    staleTime: '30 seconds',
    idleTimeToLive: '2 minutes',
    tags: [ConnectionsTag, ProjectsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) =>
        client.ListGitHubRepositories(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
