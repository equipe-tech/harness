import type { ThreadId } from '@harness/contracts/ids'
import type {
  FollowedPullRequest,
  PullRequestBadge,
  ThreadEnvironment,
} from '@harness/contracts/pull-request'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context } from 'effect'
import type { Stream } from 'effect'

export class PullRequestWatch extends Context.Service<
  PullRequestWatch,
  {
    readonly badges: Stream.Stream<ReadonlyArray<PullRequestBadge>, WorkspaceError>
    readonly followed: Stream.Stream<ReadonlyArray<FollowedPullRequest>, WorkspaceError>
    readonly environment: (
      id: ThreadId,
      watchDiff?: boolean,
    ) => Stream.Stream<ThreadEnvironment | null, WorkspaceError>
  }
>()('web/PullRequestWatch') {}
