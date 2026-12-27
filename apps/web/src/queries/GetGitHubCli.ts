import { GitHubCli } from '@harness/contracts/github-connection'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { GitHubTag } from '../settings/github-connection.ts'
import { requireServerSupport, WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'

export class GetGitHubCli extends Query.Service<GetGitHubCli>()('settings/GetGitHubCli', {
  args: {},
  success: GitHubCli,
  error: WorkspaceError,
  staleTime: '1 minute',
  refetchInterval: '30 minutes',
  tags: [GitHubTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(WorkspaceClient, (client) => () => requireServerSupport(client.GetGitHubCli())),
  )
}
