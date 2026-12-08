import { GitHubSignIn } from '@harness/contracts/github-connection'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Command, Query } from 'effect/ui'

import { GitHubSignInStream } from '../workspace/services/WorkspaceClient.ts'

export const ConnectionsTag = Query.Tag('connections')

export class ConnectGitHub extends Command.Service<ConnectGitHub>()('settings/ConnectGitHub', {
  args: {},
  success: GitHubSignIn,
  error: WorkspaceError,
  stream: true,
  mode: 'switch',
  invalidates: () => [ConnectionsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(GitHubSignInStream, (signIn) => () => signIn))
}
