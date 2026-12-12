import { GitHubPreview, GitHubTarget } from '@harness/contracts/github-links'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (target) => client.GetGitHubPreview(target).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
