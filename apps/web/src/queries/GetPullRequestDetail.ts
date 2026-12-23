import { ThreadId } from '@harness/contracts/ids'
import { PullRequestTarget } from '@harness/contracts/pull-request'
import { PullRequestDetail } from '@harness/contracts/pull-request-detail'
import { Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import {
  PullRequestActionError,
  pullRequestActionFailure,
} from '../workspace/pull-request-commands.ts'
import { WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'

export class GetPullRequestDetail extends Query.Service<GetPullRequestDetail>()(
  'workspace/GetPullRequestDetail',
  {
    args: {
      id: ThreadId,
      target: PullRequestTarget,
      updatedAt: Schema.Number,
      revision: Schema.Natural,
    },
    success: PullRequestDetail,
    error: PullRequestActionError,
    staleTime: '1 minute',
    idleTimeToLive: '1 minute',
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) =>
        ({ id, target }) =>
          client
            .GetPullRequestDetail({ id, target })
            .pipe(Effect.mapError(pullRequestActionFailure)),
    ),
  )
}
