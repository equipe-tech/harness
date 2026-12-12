import { GitHubRepositoryList } from '@harness/contracts/github-repositories'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import { ConnectionsTag } from '../settings/github-connection.ts'
import { ProjectsTag } from '../workspace/projects-tag.ts'
import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export class ListGitHubRepositories extends Query.Service<ListGitHubRepositories>()(
  'projects/ListGitHubRepositories',
  {
    args: { login: Schema.NonEmptyString },
    success: GitHubRepositoryList,
    error: WorkspaceError,
    staleTime: 0,
    idleTimeToLive: 0,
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
