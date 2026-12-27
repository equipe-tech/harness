import { expect, test } from 'bun:test'

import type {
  LinkedPullRequest,
  PullRequest,
  PullRequestHold,
  PullRequestStack,
} from '@harness/contracts/pull-request'
import type { PullRequestDetail } from '@harness/contracts/pull-request-detail'

import { pullRequestVerdict } from './pull-request-verdict.ts'
import { layer, linked, pullRequestDetail } from './pull-request.test-utils.ts'

const now = 10_000_000
const minute = 60_000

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
    detail: pullRequestDetail(subject, detail),
    hold,
    repository: { owner: 'acme', name: 'app' },
    merging: false,
    now,
    time: () => '14:02',
  })

  return [title, note, steps.map(({ label }) => label)]
}

const commented = (body: string): Partial<PullRequestDetail> => ({
  reviewers: [{ name: 'ayla', state: 'ChangesRequested' }],
  activity: [
    {
      _tag: 'Conversation',
      id: 'PRRT_1',
      path: 'packages/billing/src/totals.ts',
      line: 14,
      resolved: false,
      outdated: false,
      comments: [{ id: 'c', author: 'ayla', body, at: 0 }],
      omitted: 0,
      at: 0,
    },
  ],
})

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
    ['Checks running', '3 of 5 checks passed · Merges once checks pass', []],
  ],
  [
    'requested changes',
    seen(
      { review: 'ChangesRequested', unresolved: 1 },
      { detail: commented('round before\nor after?') },
    ),
    ['Changes requested', 'totals.ts:14 · “round before or after?”', ['Send to agent', 'Reply']],
  ],
  [
    'a long comment cut inside an emoji',
    seen(
      { review: 'ChangesRequested', unresolved: 1 },
      { detail: commented(`${'a'.repeat(79)}🚀`) },
    ),
    ['Changes requested', `totals.ts:14 · “${'a'.repeat(79)}…”`, ['Send to agent', 'Reply']],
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
    'a comment with Markdown and hidden HTML',
    seen(
      { review: 'ChangesRequested', unresolved: 1 },
      { detail: commented('<!-- finding -->\n**Round** the total once') },
    ),
    ['Changes requested', 'totals.ts:14 · “Round the total once”', ['Send to agent', 'Reply']],
  ],
  [
    'conflicts, failing checks and requested changes together',
    seen({
      merge: 'Conflict',
      checks: 'Failing',
      review: 'ChangesRequested',
      checkRuns: [...passed, check('lint', 'Failing')],
    }),
    [
      'Conflicts with refactor/money-type, 1 of 4 checks failing and changes requested',
      'It cannot merge until they are resolved',
      ['Ask agent to rebase'],
    ],
  ],
  [
    'a workflow that needs approval beside a real failure',
    seen({
      checks: 'Failing',
      checkRuns: [
        ...passed,
        { ...check('deploy', 'Failing'), reason: 'ActionRequired' },
        { ...check('lint', 'Failing'), url: 'https://ci.test/lint' },
      ],
    }),
    ['2 of 5 checks failing', 'deploy, lint', ['Fix CI', 'View logs']],
  ],
  [
    'checks that only wait in the queue',
    seen({
      checks: 'Pending',
      checkRuns: [...passed, { ...check('deploy', 'Pending'), reason: 'Queued' }],
    }),
    ['Checks running', '3 of 4 checks passed · 1 check queued', []],
  ],
  [
    'checks that run while another waits in the queue',
    seen({
      checks: 'Pending',
      checkRuns: [
        ...passed,
        check('test', 'Pending'),
        { ...check('deploy', 'Pending'), reason: 'Queued' },
      ],
    }),
    ['Checks running', '3 of 5 checks passed · 1 check running, 1 queued', []],
  ],
  [
    'a workflow that needs approval',
    seen({
      checks: 'Failing',
      checkRuns: [...passed, { ...check('deploy', 'Failing'), reason: 'ActionRequired' }],
    }),
    ['1 of 4 checks awaiting approval', 'deploy', ['Approve on GitHub']],
  ],
  [
    'a branch behind its base',
    seen({ merge: 'Behind' }, { detail: { behindBy: 2 } }),
    ['2 commits behind refactor/money-type', 'Checks ran on an older head', ['Update branch']],
  ],
  [
    'a stack blocked below',
    seen({ stack: stack({ checks: 'Failing' }) }),
    ['Blocked by #235', '#235 has failing checks. #236 lands only after it.', ['Open #235']],
  ],
  [
    'a draft',
    seen({ state: 'Draft', checkRuns: passed }),
    ['Draft', '3 checks passed', ['Ready for review']],
  ],
  [
    'a required review',
    seen({ review: 'Required', merge: 'Blocked', checkRuns: passed }),
    ['Review required', '3 checks passed', ['Request review']],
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
    ['Couldn’t reach GitHub', 'Showing what loaded 6m ago', ['Retry', 'Open Git & GitHub']],
  ],
  [
    'a merge that lands two layers',
    seen({ unresolved: 1, stack: stack({}) }),
    ['1 unresolved comment', 'Lands #235 and #236', ['Send to agent', 'Merge stack · 2']],
  ],
  [
    'unresolved comments on a draft',
    seen({ state: 'Draft', unresolved: 1 }, { detail: commented('Round it') }),
    [
      '1 unresolved comment',
      'totals.ts:14 · “Round it”',
      ['Send to agent', 'Reply', 'Ready for review'],
    ],
  ],
  [
    'unresolved comments on a branch behind its base',
    seen({ merge: 'Behind', unresolved: 1 }),
    ['1 unresolved comment', '', ['Send to agent', 'Update branch']],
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

test('sends an approval to the pull request instead of the address that a check reports', () => {
  const subject = linked({
    checks: 'Failing',
    checkRuns: [
      {
        name: 'deploy',
        state: 'Failing',
        reason: 'ActionRequired',
        url: 'https://ci.test/approve',
      },
    ],
  })

  const { steps } = pullRequestVerdict({
    linked: subject,
    owned: true,
    detail: null,
    hold: null,
    repository: null,
    merging: false,
    now,
    time: () => '14:02',
  })

  expect(steps.map(({ step }) => step)).toEqual([
    { _tag: 'Logs', url: 'https://github.com/acme/app/pull/236' },
  ])
})
