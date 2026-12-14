import { GitHubStatus } from '@harness/contracts/github-connection'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Ref } from 'effect'
import { Query } from 'effect/ui'

import { ConnectionsTag } from '../settings/github-connection.ts'
import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'
import { ListGitHubOrganizations } from './ListGitHubOrganizations.ts'
import { ListGitHubRepositories } from './ListGitHubRepositories.ts'

export class GetGitHubStatus extends Query.Service<GetGitHubStatus>()('settings/GetGitHubStatus', {
  args: {},
  success: GitHubStatus,
  error: WorkspaceError,
  staleTime: 0,
  idleTimeToLive: 0,
  tags: [ConnectionsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      const lastLogin = yield* Ref.make<string | undefined>(undefined)

      return () =>
        client.GetGitHubStatus().pipe(
          Effect.mapError(workspaceFailure),
          Effect.tap((status) =>
            Effect.gen(function* () {
              const login = status._tag === 'SignedIn' && status.ready ? status.login : undefined
              const previous = yield* Ref.getAndSet(lastLogin, login)

              if (previous !== undefined && previous !== login) {
                yield* ListGitHubOrganizations.invalidate()

                yield* ListGitHubRepositories.invalidate()
              }
            }),
          ),
        )
    }),
  )
}
