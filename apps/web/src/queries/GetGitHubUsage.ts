import { GitHubUsage } from '@harness/contracts/github-connection'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { GitHubTag } from '../settings/github-connection.ts'
import { requireServerSupport, WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'

export class GetGitHubUsage extends Query.Service<GetGitHubUsage>()('settings/GetGitHubUsage', {
  args: {},
  success: GitHubUsage,
  error: WorkspaceError,
  staleTime: 0,
  idleTimeToLive: 0,
  refetchInterval: '1 minute',
  tags: [GitHubTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(WorkspaceClient, (client) => () => requireServerSupport(client.GetGitHubUsage())),
  )
}
