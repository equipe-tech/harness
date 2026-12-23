import { expect, test } from 'bun:test'

import type {
  LinkedPullRequest,
  PullRequest,
  PullRequestHold,
  PullRequestStack,
} from '@harness/contracts/pull-request'
import type { PullRequestDetail } from '@harness/contracts/pull-request-detail'

import { pullRequestVerdict } from './pull-request-verdict.ts'
import { layer, linked } from './pull-request.test-utils.ts'

const now = 10_000_000
const minute = 60_000

const detailOf = (
  { pullRequest }: LinkedPullRequest,
  change: Partial<PullRequestDetail>,
): PullRequestDetail => ({
  pullRequest,
  author: 'nothingrotf',
  createdAt: 0,
  body: '',
  ended: null,
  behindBy: 0,
  reviewers: [],
  suggested: [],
  comments: 0,
  openConversations: 0,
  activity: [],
  omitted: false,
  autoMerge: null,
  canAutoMerge: false,
  canReopen: false,
  canDeleteBranch: false,
  ...change,
})

const seen = (
  change: Partial<PullRequest>,
  {
    link = {},
    detail = {},
    hold = null,
    owned = true,
  }: {
    readonly link?: Partial<LinkedPullRequest>
    readonly detail?: Partial<PullRequestDetail>
    readonly hold?: PullRequestHold | null
    readonly owned?: boolean
  } = {},
) => {
  const subject = linked({ base: 'refactor/money-type', ...change }, link)

  const { title, note, steps } = pullRequestVerdict({
    linked: subject,
    owned,
    detail: detailOf(subject, detail),
    hold,
    repository: { owner: 'acme', name: 'app' },
    merging: false,
    now,
    time: () => '14:02',
  })

  return [title, note, steps.map(({ label }) => label)]
}

const check = (
  name: string,
  state: PullRequest['checkRuns'][number]['state'],
  summary?: string,
) => ({ name, state, url: `https://ci.test/${name}`, ...(summary && { summary }) })

const passed = [check('a', 'Passing'), check('b', 'Passing'), check('c', 'Passing')]

const stack = (below: Parameters<typeof layer>[1]): PullRequestStack => ({
  source: 'Native',
  base: 'next',
  position: 2,
  layers: [layer(235, below), layer(236)],
})

test.each([
  [
    'failing checks',
    seen({
      checks: 'Failing',
      checkRuns: [...passed, check('test', 'Failing', '3 failures'), check('lint', 'Failing')],
    }),
    ['2 of 5 checks failing', 'test · 3 failures, lint', ['Fix CI', 'View logs']],
  ],
  [
    'running checks with auto-merge',
    seen(
      { checks: 'Pending', checkRuns: [...passed, check('d', 'Pending'), check('e', 'Pending')] },
      { detail: { autoMerge: { method: 'Squash' } } },
    ),
    ['3 of 5 checks passed', 'Merges once checks pass', ['Cancel auto-merge']],
  ],
  [
    'requested changes',
    seen(
      { review: 'ChangesRequested', unresolved: 1 },
      {
        detail: {
          reviewers: [{ name: 'ayla', state: 'ChangesRequested' }],
          activity: [
            {
              _tag: 'Conversation',
              id: 'PRRT_1',
              path: 'packages/billing/src/totals.ts',
              line: 14,
              resolved: false,
              outdated: false,
              comments: [{ id: 'c', author: 'ayla', body: 'round before\nor after?', at: 0 }],
              omitted: 0,
              at: 0,
            },
          ],
        },
      },
    ),
    [
      '1 review asks for changes',
      'totals.ts:14 · “round before or after?”',
      ['Send to agent', 'Reply'],
    ],
  ],
  [
    'conflicts',
    seen({ merge: 'Conflict' }),
    [
      'Conflicts with refactor/money-type',
      'It cannot merge until they are resolved',
      ['Ask agent to rebase'],
    ],
  ],
  [
    'a branch behind its base',
    seen({ merge: 'Behind' }, { detail: { behindBy: 2 } }),
    ['2 commits behind refactor/money-type', 'Checks ran on an older head', ['Update branch']],
  ],
  [
    'a stack blocked below',
    seen({ stack: stack({ checks: 'Failing' }) }),
    ['Stack needs attention', '#235 has failing checks. #236 lands only after it.', ['Open #235']],
  ],
  [
    'a draft',
    seen({ state: 'Draft', checkRuns: passed }),
    ['Draft', '3 checks passed', ['Ready for review']],
  ],
  [
    'a required review',
    seen({ review: 'Required', merge: 'Blocked', checkRuns: passed }),
    ['Waiting for an approving review', '3 checks passed', ['Request review']],
  ],
  [
    'a merged stack',
    seen(
      { state: 'Merged', stack: stack({ state: 'Merged' }) },
      { detail: { ended: { by: 'ayla', at: now - 2 * minute }, canDeleteBranch: true } },
    ),
    ['Merged into next', 'Landed #235 and #236 · 2m ago', ['Archive thread', 'Delete branch']],
  ],
  [
    'a closed pull request',
    seen(
      { state: 'Closed' },
      { detail: { ended: { by: 'nothingrotf', at: now - 4 * minute }, canReopen: true } },
    ),
    ['Closed without merging', 'nothingrotf closed this 4m ago', ['Reopen']],
  ],
  [
    'an unreachable GitHub',
    seen({ observedAt: now - 6 * minute }, { hold: { reason: 'Offline', until: null } }),
    ['Couldn’t reach GitHub', 'Showing what loaded 6m ago', ['Retry', 'Open Connections']],
  ],
  [
    'a merge that lands two layers',
    seen({ unresolved: 1, stack: stack({}) }),
    [null, 'Lands #235 and #236', ['Send to agent', 'Merge stack · 2']],
  ],
  [
    'a layer below that merged',
    seen({}, { link: { restack: 'BelowMerged' } }),
    [
      'Restack needed',
      'A layer below merged, and this branch still carries its commits.',
      ['Ask agent to restack'],
    ],
  ],
])('says what holds %s and how to continue', (_, verdict, expected) => {
  expect(verdict).toEqual(expected)
})

test('offers no write for a layer that the thread does not own', () => {
  const other = { link: { current: false }, owned: false }

  expect(seen({ state: 'Draft' }, other)[2]).toEqual([])

  expect(seen({}, other)[2]).toEqual([])

  expect(seen({ merge: 'Conflict' }, other)[2]).toEqual(['Open #236 in a new thread'])
})
