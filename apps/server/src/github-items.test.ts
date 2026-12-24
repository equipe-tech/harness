import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { GitHubFailure } from './github-graphql.ts'
import type { GitHubInput } from './github-graphql.ts'
import { gitHubItems } from './github-items.ts'

const failure = new GitHubFailure({ hold: { reason: 'Offline', until: null }, detail: '' })

const read = async (data: unknown) => {
  const sent: Array<GitHubInput> = []
  const queries: Array<string> = []

  const items = gitHubItems({
    graphql: (query, variables) =>
      Effect.sync(() => {
        queries.push(query)

        sent.push(variables)

        return { body: null, data, errors: [], status: null, failure }
      }),
  })

  const result = await items([
    { owner: 'team', name: 'app', number: 7 },
    { owner: 'team', name: 'docs', number: 8 },
    { owner: 'team', name: 'app', number: 9 },
  ]).pipe(
    Effect.match({ onFailure: ({ reason }) => reason, onSuccess: (found) => found }),
    Effect.runPromise,
  )

  const bindings = queries.flatMap((query) =>
    [
      ...query.matchAll(
        /(i\d+): repository\(owner: \$(\w+), name: \$(\w+)\)\s*\{\s*item: issueOrPullRequest\(number: \$(\w+)\)/gu,
      ),
    ].map((match) => match.slice(1)),
  )

  return { sent, bindings, result }
}

const author = { login: 'ayla', avatarUrl: 'https://evil.example/a.png' }

test('reads every reference in one request and keeps the order around a missing one', async () => {
  const { sent, bindings, result } = await read({
    i0: {
      item: {
        __typename: 'PullRequest',
        number: 7,
        title: 'Fix totals',
        createdAt: '2026-12-01T10:00:00Z',
        author,
        pullState: 'OPEN',
        isDraft: false,
        mergeable: 'CONFLICTING',
        reviewDecision: 'APPROVED',
        isInMergeQueue: false,
        additions: 3,
        deletions: 1,
        changedFiles: 2,
        commits: { nodes: [{ commit: { statusCheckRollup: { state: 'EXPECTED' } } }] },
      },
    },
    i1: null,
    i2: {
      item: {
        __typename: 'Issue',
        number: 9,
        title: 'Totals drift',
        createdAt: '2026-12-01T10:00:00Z',
        author: null,
        issueState: 'CLOSED',
        stateReason: 'NOT_PLANNED',
      },
    },
  })

  expect(sent).toEqual([
    { o0: 'team', r0: 'app', n0: 7, o1: 'team', r1: 'docs', n1: 8, o2: 'team', r2: 'app', n2: 9 },
  ])

  expect(bindings).toEqual([
    ['i0', 'o0', 'r0', 'n0'],
    ['i1', 'o1', 'r1', 'n1'],
    ['i2', 'o2', 'r2', 'n2'],
  ])

  expect(result).toMatchObject([
    {
      item: { _tag: 'PullRequest', number: 7, state: 'Open' },
      author: { login: 'ayla', avatarUrl: null },
      pull: { checks: 'Pending', review: 'Approved', conflict: true },
    },
    null,
    { item: { _tag: 'Issue', number: 9, state: 'NotPlanned' }, author: null, pull: null },
  ])
})

test('fails when GitHub returns no data', async () => {
  expect((await read(undefined)).result).toBe('Unavailable')
})
