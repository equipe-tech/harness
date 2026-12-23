import { ThreadId } from '@harness/contracts/ids'
import { PullRequestTarget } from '@harness/contracts/pull-request'
import { DiffFiles } from '@harness/contracts/pull-request-detail'
import { Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import {
  PullRequestActionError,
  pullRequestActionFailure,
} from '../workspace/pull-request-commands.ts'
import { WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'

export class GetDiffFiles extends Query.Service<GetDiffFiles>()('workspace/GetDiffFiles', {
  args: {
    id: ThreadId,
    target: Schema.NullOr(PullRequestTarget),
    version: Schema.String,
    revision: Schema.Natural,
  },
  success: DiffFiles,
  error: PullRequestActionError,
  staleTime: '1 minute',
  idleTimeToLive: '1 minute',
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) =>
        ({ id, target }) =>
          (target === null
            ? client.GetCheckoutFiles({ id })
            : client.GetPullRequestFiles({ id, target })
          ).pipe(Effect.mapError(pullRequestActionFailure)),
    ),
  )
}
