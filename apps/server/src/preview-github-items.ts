import type {
  GitHubItemStatus,
  GitHubItemTarget,
  GitHubPreview,
  GitHubTarget,
} from '@harness/contracts/github-links'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'

import { GitHubPreviews } from './github-previews.ts'

const minute = 60_000

const author = { login: 'nothingrotf', avatarUrl: null }

type Pull = NonNullable<GitHubItemStatus['pull']>

type PullState = Extract<GitHubItemStatus['item'], { _tag: 'PullRequest' }>['state']

export const previewReferences = [
  '### GitHub references',
  '',
  'The rounding fix is open as [#214](https://github.com/equipe-tech/harness/pull/214) and builds on https://github.com/equipe-tech/harness/commit/9c41e07. It replaces [#209](https://github.com/equipe-tech/harness/pull/209), which was closed, and closes [#198](https://github.com/equipe-tech/harness/issues/198).',
  '',
  '| Pull request | What it does |',
  '| --- | --- |',
  '| [#211](https://github.com/equipe-tech/harness/pull/211) | Rounds the ledger once |',
  '| [#215](https://github.com/equipe-tech/harness/pull/215) | Backfills the stored invoices |',
  '| [#216](https://github.com/equipe-tech/harness/pull/216) | Shares one rounding helper |',
  '| [#217](https://github.com/equipe-tech/harness/pull/217) | Exports the tax report |',
  '| [#218](https://github.com/equipe-tech/harness/pull/218) | Drops the nightly job |',
  '| [#219](https://github.com/equipe-tech/harness/pull/219) | Documents the totals |',
  '',
  'The [ledger rounding](https://github.com/equipe-tech/harness/pull/211) is merged, the [tax report](https://github.com/equipe-tech/harness/pull/217) still conflicts with its base, and the [invoice audit](https://github.com/equipe-tech/harness/issues/220) stays open. GitHub did not answer for [#999](https://github.com/equipe-tech/harness/pull/999).',
].join('\n')

const statuses = (now: number): ReadonlyArray<GitHubItemStatus> => {
  const pull = (
    number: number,
    title: string,
    state: PullState,
    details: Partial<Pull> = {},
  ): GitHubItemStatus => ({
    item: { _tag: 'PullRequest', number, state },
    title,
    author,
    openedAt: now - number * minute,
    pull: {
      checks: 'Passing',
      review: 'None',
      conflict: false,
      queued: false,
      additions: 128,
      deletions: 37,
      changedFiles: 6,
      ...details,
    },
    checkedAt: now,
  })

  const issue = (
    number: number,
    title: string,
    state: Extract<GitHubItemStatus['item'], { _tag: 'Issue' }>['state'],
  ): GitHubItemStatus => ({
    item: { _tag: 'Issue', number, state },
    title,
    author,
    openedAt: now - number * minute,
    pull: null,
    checkedAt: now,
  })

  return [
    issue(198, 'Three-line orders land a cent off', 'Completed'),
    pull(209, 'Round each line up', 'Closed'),
    pull(211, 'Round the ledger once, after tax', 'Merged', { review: 'Approved' }),
    pull(214, 'Round the invoice total once, after tax', 'Open', { review: 'Approved' }),
    pull(215, 'Backfill the stored invoices', 'Draft', { checks: 'Pending' }),
    pull(216, 'Share one rounding helper', 'Open', { checks: 'Pending' }),
    pull(217, 'Export the tax report', 'Open', { conflict: true }),
    pull(218, 'Drop the nightly invoice job', 'Open', { queued: true, review: 'Approved' }),
    pull(219, 'Document how totals round', 'Open', { review: 'ChangesRequested' }),
    issue(220, 'Audit the invoices of the last quarter', 'Open'),
  ]
}

const inHarness = ({ owner, name }: Pick<GitHubItemTarget, 'owner' | 'name'>) =>
  owner === 'equipe-tech' && name === 'harness'

const unknown = Effect.fail(new WorkspaceError({ reason: 'ReadOnly' }))

export const previewGitHubItems = (now: number) => {
  const known = statuses(now)

  const find = (target: GitHubItemTarget) =>
    (inHarness(target) && known.find(({ item }) => item.number === target.number)) || null

  const preview = (target: GitHubTarget): Effect.Effect<GitHubPreview, WorkspaceError> => {
    const repository = `${target.owner}/${target.name}`

    if (target._tag === 'Commit') {
      return inHarness(target)
        ? Effect.succeed({
            repository,
            item: { _tag: 'Commit', sha: target.sha },
            entry: {
              action: 'Committed',
              author,
              at: now - 40 * minute,
              text: 'Move the rounding to the invoice total',
            },
            checkedAt: now,
          })
        : unknown
    }

    const status = find(target)

    return status === null
      ? unknown
      : Effect.succeed({
          repository,
          item: status.item,
          entry: {
            action: 'Opened',
            author: status.author,
            at: status.openedAt,
            text: status.title,
          },
          checkedAt: now,
        })
  }

  return Layer.succeed(GitHubPreviews, {
    remote: (id) =>
      Effect.succeed(id === 'case-references' ? { owner: 'equipe-tech', name: 'harness' } : null),
    items: (targets) => Effect.succeed(targets.map(find)),
    preview,
  })
}
