import { GitHubStatus } from '@harness/contracts/github-connection'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { ConnectionsTag } from '../settings/github-connection.ts'
import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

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

      return () => client.GetGitHubStatus().pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
