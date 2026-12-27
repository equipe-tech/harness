import type { GitHubCli, GitHubSignIn } from '@harness/contracts/github-connection'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context } from 'effect'
import type { Stream } from 'effect'

export class GitHubStreams extends Context.Service<
  GitHubStreams,
  {
    readonly connect: Stream.Stream<GitHubSignIn, WorkspaceError>
    readonly grant: (login: string) => Stream.Stream<GitHubSignIn, WorkspaceError>
    readonly update: Stream.Stream<GitHubCli, WorkspaceError>
  }
>()('web/GitHubStreams') {}
