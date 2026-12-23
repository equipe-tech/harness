import {
  gitHubItemLimit,
  GitHubItemStatus,
  GitHubItemTarget,
} from '@harness/contracts/github-links'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Request, RequestResolver, Schema } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

interface ItemRequest extends Request.Request<GitHubItemStatus | null, WorkspaceError> {
  readonly _tag: 'ItemRequest'
  readonly target: GitHubItemTarget
}

const ItemRequest = Request.tagged<ItemRequest>('ItemRequest')

export class GetGitHubItem extends Query.Service<GetGitHubItem>()('workspace/GetGitHubItem', {
  args: GitHubItemTarget,
  success: Schema.NullOr(GitHubItemStatus),
  error: WorkspaceError,
  staleTime: '2 minutes',
  idleTimeToLive: '10 minutes',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      const resolver = RequestResolver.fromEffectTagged<ItemRequest>()({
        ItemRequest: (entries) =>
          client
            .GetGitHubItems({ items: entries.map(({ request }) => request.target) })
            .pipe(Effect.mapError(workspaceFailure)),
      }).pipe(RequestResolver.setDelay('30 millis'), RequestResolver.batchN(gitHubItemLimit))

      return (target) => Effect.request(ItemRequest({ target }), resolver)
    }),
  )
}
