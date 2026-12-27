import { expect, test } from 'bun:test'

import type { PullRequestChange } from '@harness/contracts/pull-request-detail'
import { Effect } from 'effect'

import { GitHubFailure } from './github-graphql.ts'
import type { GitHubTransport } from './github-graphql.ts'
import { pullRequestChanges } from './pull-request-changes.ts'

const target = { owner: 'team', name: 'app', number: 7 }
const head = 'a'.repeat(40)
const moved = 'b'.repeat(40)

const scripted = (
  subject: {
    readonly id?: string
    readonly state?: string
    readonly headRefName?: string
    readonly isCrossRepository?: boolean
  } = {},
  reason: 'Offline' | 'Refused' | null = null,
) => {
  const writes: Array<unknown> = []

  const failure = new GitHubFailure({
    hold: { reason: reason ?? 'Refused', until: null },
    detail: 'Review is pending.',
  })

  const reply = (data: unknown, body: unknown = null) => ({
    body,
    data,
    errors: [],
    status: null,
    failure,
  })

  const answer = (query: string) => {
    if (query.includes('node(id: $id)')) {
      return { node: { pullRequest: { id: 'PR_7' } } }
    }

    return {
      repository: {
        id: 'R_1',
        defaultBranchRef: { name: 'main' },
        pullRequest: {
          id: 'PR_7',
          state: 'OPEN',
          headRefOid: head,
          headRefName: 'feat/totals',
          isCrossRepository: false,
          ...subject,
        },
      },
    }
  }

  const transport: GitHubTransport = {
    quota: () => undefined,
    confirmAccount: Effect.void,
    graphql: (query, variables) =>
      Effect.suspend(() => {
        if (!query.startsWith('mutation')) {
          return Effect.succeed(reply(answer(query)))
        }

        writes.push([/result: (\w+)/u.exec(query)?.[1], variables['input']])

        return reason === null
          ? Effect.succeed(reply({ result: { clientMutationId: null } }))
          : Effect.fail(failure)
      }),
    rest: (method, path, body) =>
      Effect.sync(() => {
        writes.push([method, path, body])

        return reply(undefined, { url: 'https://api.github.com/created' })
      }),
    oneLine: (message) => message,
    signIn: Effect.succeed((operation) => operation),
  }

  const change = (requested: PullRequestChange) =>
    Effect.runPromise(
      pullRequestChanges(transport)(target, requested).pipe(
        Effect.match({
          onFailure: (error) => (error._tag === 'PullRequestError' ? error.detail : error._tag),
          onSuccess: () => 'done',
        }),
      ),
    )

  return { writes, change }
}

const lineComment = { _tag: 'LineComment', path: 'a.ts', side: 'After', body: 'Why?' } as const

test('publishes a line range as one comment on the head that was read', async () => {
  const { writes, change } = scripted()

  expect(await change({ ...lineComment, from: 9, to: 4, head })).toBe('done')

  expect(writes).toEqual([
    [
      'POST',
      'repos/team/app/pulls/7/comments',
      {
        body: 'Why?',
        path: 'a.ts',
        commit_id: head,
        line: 9,
        side: 'RIGHT',
        start_line: 4,
        start_side: 'RIGHT',
      },
    ],
  ])
})

test('writes nothing when the head moved after the page was read', async () => {
  const { writes, change } = scripted({ state: 'MERGED' })
  const refusal = 'The pull request changed. Review it again before you continue.'

  expect(await change({ ...lineComment, from: 1, to: 1, head: moved })).toBe(refusal)

  expect(await change({ _tag: 'AutoMerge', method: 'Squash', head: moved })).toBe(refusal)

  expect(await change({ _tag: 'DeleteBranch', head: moved })).toBe(refusal)

  expect(writes).toEqual([])
})

test('deletes only the merged branch, at the commit that merged', async () => {
  const refusal = 'Only the merged branch of this repository can be deleted.'

  const kept = [
    scripted(),
    scripted({ state: 'MERGED', isCrossRepository: true }),
    scripted({ state: 'MERGED', headRefName: 'main' }),
  ]

  for (const { change, writes } of kept) {
    expect(await change({ _tag: 'DeleteBranch', head })).toBe(refusal)

    expect(writes).toEqual([])
  }

  const { writes, change } = scripted({ state: 'MERGED' })

  expect(await change({ _tag: 'DeleteBranch', head })).toBe('done')

  expect(writes).toEqual([
    [
      'updateRefs',
      {
        repositoryId: 'R_1',
        refUpdates: [{ name: 'refs/heads/feat/totals', beforeOid: head, afterOid: '0'.repeat(40) }],
      },
    ],
  ])
})

test('does not answer a conversation of another pull request', async () => {
  const { writes, change } = scripted({ id: 'PR_8' })

  expect(await change({ _tag: 'Reply', conversation: 'PRRT_1', body: 'Done.' })).toBe(
    'That conversation belongs to another pull request.',
  )

  expect(writes).toEqual([])
})

test('asks for a check before a retry when GitHub never answered', async () => {
  const lost = scripted({}, 'Offline')
  const refused = scripted({}, 'Refused')

  expect(await lost.change({ _tag: 'Comment', body: 'Done.' })).toBe(
    'GitHub did not confirm the request. Check the pull request before you try again.',
  )

  expect(await refused.change({ _tag: 'Comment', body: 'Done.' })).toBe('Review is pending.')
})
