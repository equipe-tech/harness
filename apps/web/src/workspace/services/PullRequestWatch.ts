import type { ThreadId } from '@harness/contracts/ids'
import type {
  FollowedPullRequest,
  PullRequestBadge,
  ThreadEnvironment,
} from '@harness/contracts/pull-request'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context, Layer, Stream } from 'effect'
import type { Schedule } from 'effect'

import type { OpenWatch } from './WorkspaceClient.ts'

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

const interrupted = Stream.suspend(() => Stream.fail(new WorkspaceError({ reason: 'Unavailable' })))

export const pullRequestWatch = (
  open: OpenWatch,
  watchRetry: Schedule.Schedule<unknown, WorkspaceError>,
  unknownRequest: (defect: unknown) => boolean,
) => {
  const followed = <A, B>(
    watch: Stream.Stream<A, WorkspaceError>,
    unsupported: Stream.Stream<B>,
  ): Stream.Stream<A | B, WorkspaceError> =>
    watch.pipe(
      Stream.concat(interrupted),
      Stream.catchDefect((defect) => (unknownRequest(defect) ? unsupported : interrupted)),
      Stream.retry(watchRetry),
    )

  return Layer.succeed(PullRequestWatch, {
    badges: followed(
      open((client, headers) => client.WatchPullRequestStatuses(undefined, { headers })),
      Stream.empty,
    ),
    followed: followed(
      open((client, headers) => client.WatchFollowedPullRequests(undefined, { headers })),
      Stream.succeed([]),
    ),
    environment: (id, watchDiff = false) =>
      followed(
        open((client, headers) => client.WatchThreadEnvironment({ id, watchDiff }, { headers })),
        Stream.succeed(null),
      ),
  })
}
