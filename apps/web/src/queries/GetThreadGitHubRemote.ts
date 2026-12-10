import { GitHubRemote } from '@harness/contracts/github-links'
import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export class GetThreadGitHubRemote extends Query.Service<GetThreadGitHubRemote>()(
  'workspace/GetThreadGitHubRemote',
  {
    args: { id: ThreadId },
    success: Schema.NullOr(GitHubRemote),
    error: WorkspaceError,
    staleTime: '5 minutes',
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) =>
        client.GetThreadGitHubRemote(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
