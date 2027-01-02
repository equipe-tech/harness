import { expect, test } from 'bun:test'

import { Effect, Schema } from 'effect'

import type { Pull } from './fake-github-world.test-utils.ts'
import { offline, reply, withGitHub, world } from './github-pull-requests.test-utils.ts'

const app = { owner: 'team', name: 'app' }

const node = (number: number, fields: Pull = {}) => ({
  number,
  title: `Change ${number}`,
  state: 'OPEN',
  isDraft: false,
  headRefName: `feat/${number}`,
  baseRefName: 'main',
  updatedAt: '2026-12-01T00:00:00Z',
  author: { login: 'ana' },
  ...fields,
})

const named = { owner: { login: 'team' }, name: 'app' }

const decodeInput = Schema.decodeUnknownSync(
  Schema.Struct({ query: Schema.String, variables: Schema.Record(Schema.String, Schema.Unknown) }),
)

const searched = (answer: ReturnType<typeof reply>, query: string) =>
  withGitHub(world({ script: { query: [answer] } }), ({ service, calls }) =>
    Effect.gen(function* () {
      const found = yield* Effect.result(service.search(app, query))
      const sent = (yield* calls).filter(({ kind }) => kind === 'query')

      return { found, sent: sent.map(({ input }) => decodeInput(input)) }
    }),
  )

test('lists recent pull requests in every state and fits hostile text in a mention', async () => {
  const { found } = await searched(
    reply(0, {
      data: {
        repository: {
          ...named,
          pullRequests: {
            nodes: [
              node(1),
              node(2, { isDraft: true, author: null }),
              node(3, { state: 'MERGED', title: '   ' }),
              node(4, { state: 'CLOSED', title: 'x'.repeat(400) }),
              { number: 'broken' },
            ],
          },
        },
      },
    }),
    '',
  )

  expect(found).toMatchObject({
    success: {
      repository: app,
      pullRequests: [
        { number: 1, state: 'Open', branch: 'feat/1', base: 'main', author: 'ana' },
        { number: 2, state: 'Draft', author: null },
        { number: 3, state: 'Merged', title: '#3' },
        { number: 4, state: 'Closed', title: `${'x'.repeat(255)}…` },
      ],
    },
  })
})

test('searches text as one quoted phrase inside the repository', async () => {
  const { found, sent } = await searched(
    reply(0, { data: { repository: named, search: { nodes: [node(7)] } } }),
    'quota',
  )

  expect(sent.map(({ variables }) => variables)).toEqual([
    { ...app, search: 'is:pr "quota" sort:updated-desc repo:team/app' },
  ])

  expect(found).toMatchObject({ success: { pullRequests: [{ number: 7 }] } })
})

test('answers a number without a pull request with no match', async () => {
  const missing = reply(
    1,
    {
      data: { repository: { ...named, pullRequest: null } },
      errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest' }],
    },
    'gh: Could not resolve to a PullRequest',
  )

  const { found, sent } = await searched(missing, '12')

  expect(sent.map(({ variables }) => variables)).toEqual([{ ...app, number: 12 }])
  expect(found).toMatchObject({ success: { pullRequests: [] } })
})

test('does not ask GitHub for a number it cannot hold', async () => {
  const { found, sent } = await searched(offline, '99999999999')

  expect(sent).toEqual([])
  expect(found).toMatchObject({ success: { pullRequests: [] } })
})

test.each([
  ['Offline', offline],
  [
    'Refused',
    reply(
      1,
      {
        data: { repository: null },
        errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }],
      },
      'gh: Could not resolve to a Repository',
    ),
  ],
] as const)('reports %s instead of an empty list', async (reason, answer) => {
  const { found } = await searched(answer, '')

  expect(found).toMatchObject({ failure: { hold: { reason } } })
})
