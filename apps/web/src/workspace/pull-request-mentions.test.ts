import { expect, test } from 'bun:test'

import type { PullRequestHold } from '@harness/contracts/pull-request'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Cause } from 'effect'
import { AsyncResult } from 'effect/reactivity'

import { clockTime } from './components/MessageTime.ts'
import { Trigger } from './composer-trigger.ts'
import { match, matches } from './pull-request-match.test-utils.ts'
import { pullRequestDrawer, pullRequestLookup } from './pull-request-mentions.ts'

type Answer = Parameters<typeof pullRequestLookup>[1]

const answered = (...input: Parameters<typeof matches>): Answer =>
  AsyncResult.success(matches(...input))

const initial: Answer = AsyncResult.initial()

const drawer = (query: string, recentPullRequests: Answer, foundPullRequests: Answer = initial) =>
  pullRequestDrawer({ recentPullRequests, foundPullRequests }, query, ({ label }) => label)

const lookup = (query: string, recent: Answer = initial) =>
  pullRequestLookup(
    { trigger: Trigger.Open({ character: '#', start: 0, query, active: null }), sending: false },
    recent,
  )

test('asks GitHub only for text and for a number that the recent list does not hold', () => {
  const recent = answered([match(12)])

  expect([
    lookup('', recent),
    lookup('12', recent),
    lookup('0013', recent),
    lookup('0', recent),
    lookup('quota', recent),
    lookup('quota', answered([], { repository: null })),
    lookup('x'.repeat(101), recent),
  ]).toEqual([undefined, undefined, '13', undefined, 'quota', undefined, undefined])
})

const until = Date.UTC(2027, 0, 2, 12)

const holds: ReadonlyArray<readonly [PullRequestHold['reason'], number | null, string]> = [
  ['SignedOut', null, 'Sign in to GitHub in Settings to list pull requests'],
  ['MissingCli', null, 'Install the GitHub CLI on the server to list pull requests'],
  ['Refused', null, 'GitHub refused the request. Check your access to this repository'],
  ['Offline', null, 'Could not reach GitHub to list pull requests'],
  ['RateLimited', until, `GitHub is limiting requests. Try again after ${clockTime(until)}`],
]

test.each(holds)('explains %s and lets Enter send the text', (reason, end, line) => {
  const held = answered([], { hold: { reason, until: end } })

  expect(drawer('', held)).toMatchObject({ empty: line, unchosen: 'Send' })
  expect(drawer('12', held, held)).toMatchObject({ empty: line, unchosen: 'Send' })
})

test('explains a missing repository, no result, an older server and a pending search', () => {
  const outdated: Answer = AsyncResult.failure(
    Cause.fail(new WorkspaceError({ reason: 'ServerOutdated' })),
  )

  expect(
    [
      drawer('', answered([], { repository: null })),
      drawer('quota', answered([], { repository: null })),
      drawer('', answered([])),
      drawer('quota', answered([]), answered([])),
      drawer('', outdated),
      drawer('quota', answered([match(1)])),
    ].map(({ empty, unchosen }) => [empty, unchosen]),
  ).toEqual([
    ['This project has no GitHub repository', 'Send'],
    ['This project has no GitHub repository', 'Send'],
    ['No pull requests in this repository', 'Send'],
    ['No pull request matches quota', 'Send'],
    ['Update the Harness server to list pull requests', 'Send'],
    ['Finding pull requests…', 'Send'],
  ])
})

test('chooses no row while the exact number is still on its way', () => {
  const recent = answered([match(1234)])

  const labels = ({ groups }: ReturnType<typeof drawer>) =>
    groups.flatMap(({ rows }) => rows.map(({ label }) => label))

  const pending = drawer('123', recent)
  const settled = drawer('123', recent, answered([match(123)]))

  expect([labels(pending), pending.unchosen]).toEqual([['#1234'], 'Wait'])
  expect([labels(settled), settled.unchosen]).toEqual([['#123', '#1234'], undefined])
})

test('keeps the linked pull requests and the reason when GitHub cannot answer', () => {
  const held = answered([], {
    hold: { reason: 'Offline', until: null },
    linked: [match(4, { name: 'other', title: 'Shared', state: 'Merged' })],
  })

  expect(drawer('', held)).toMatchObject({
    status: 'Could not reach GitHub to list pull requests',
    groups: [{ rows: [{ label: '#4', description: 'acme/other · Shared', aside: 'Merged' }] }],
  })
})
