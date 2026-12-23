import { GitHubItemStatus, GitHubItemTarget } from '@harness/contracts/github-links'
import { Effect } from 'effect'
import { Command } from 'effect/ui'

import { GetGitHubItem } from '../queries/GetGitHubItem.ts'

export class RecordGitHubItem extends Command.Service<RecordGitHubItem>()(
  'workspace/RecordGitHubItem',
  {
    args: { target: GitHubItemTarget, status: GitHubItemStatus },
    success: GitHubItemStatus,
    invalidates: ({ target }) => [GetGitHubItem.entry(target)],
    writes: (status, { target }) => [GetGitHubItem.set(target, status)],
  },
) {
  static readonly layer = this.toLayer(Effect.succeed(({ status }) => Effect.succeed(status)))
}
