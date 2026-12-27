import { GitHubCli, GitHubSignIn } from '@harness/contracts/github-connection'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Command, Query } from 'effect/ui'

import { GitHubStreams } from '../workspace/services/GitHubStreams.ts'

export const GitHubTag = Query.Tag('github')

export class ConnectGitHub extends Command.Service<ConnectGitHub>()('settings/ConnectGitHub', {
  args: {},
  success: GitHubSignIn,
  error: WorkspaceError,
  stream: true,
  mode: 'switch',
  invalidates: () => [GitHubTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      GitHubStreams,
      ({ connect }) =>
        () =>
          connect,
    ),
  )
}

export class GrantGitHubAccess extends Command.Service<GrantGitHubAccess>()(
  'settings/GrantGitHubAccess',
  {
    args: {},
    success: GitHubSignIn,
    error: WorkspaceError,
    stream: true,
    mode: 'switch',
    invalidates: () => [GitHubTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      GitHubStreams,
      ({ grant }) =>
        () =>
          grant,
    ),
  )
}

export class UpdateGitHubCli extends Command.Service<UpdateGitHubCli>()(
  'settings/UpdateGitHubCli',
  {
    args: {},
    success: GitHubCli,
    error: WorkspaceError,
    stream: true,
    mode: 'queue',
    invalidates: () => [GitHubTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      GitHubStreams,
      ({ update }) =>
        () =>
          update,
    ),
  )
}
