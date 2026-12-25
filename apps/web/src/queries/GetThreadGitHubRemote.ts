import { GitHubRemote } from '@harness/contracts/github-links'
import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Query } from 'effect/ui'

import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class GetThreadGitHubRemote extends Query.Service<GetThreadGitHubRemote>()(
  'workspace/GetThreadGitHubRemote',
  {
    args: { id: ThreadId },
    success: Schema.NullOr(GitHubRemote),
    error: WorkspaceError,
    staleTime: '5 minutes',
  },
) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.GetThreadGitHubRemote))
}
