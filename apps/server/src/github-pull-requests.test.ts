import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type { PullRequest } from '@harness/contracts/pull-request'
import { Clock, Effect, FileSystem, Layer } from 'effect'

import {
  checks,
  commit,
  offline,
  pull,
  reply,
  repository,
  run,
  withGitHub,
  world,
} from './github-pull-requests.test-utils.ts'
import { GitHubPullRequests } from './github-pull-requests.ts'
import type { ObserveQuery } from './pull-request-lookup.ts'

const app = { owner: 'team', name: 'app' }

const observe = (
  state: Parameters<typeof withGitHub>[0],
  query: Partial<ObserveQuery>,
  target = app,
) =>
  withGitHub(state, ({ service }) =>
    service.observe(target, { branches: [], numbers: [], ...query }),
  )

const layers = (found: PullRequest | undefined) =>
  found?.stack === null || found?.stack === undefined
    ? null
    : {
        source: found.stack.source,
        base: found.stack.base,
        position: found.stack.position,
        numbers: found.stack.layers.map(({ number }) => number),
      }

test('reports the merge instant without substituting the last pull request update', async () => {
  const state = world({
    repositories: {
      'team/app': repository([
        pull(1, { state: 'MERGED', mergedAt: '2026-01-01T00:00:00Z' }),
        pull(2, { state: 'MERGED', mergedAt: null }),
      ]),
    },
  })

  const { pullRequests } = await observe(state, { numbers: [1, 2] })

  expect(pullRequests.get(1)?.mergedAt).toBe(1_767_225_600_000)
  expect(pullRequests.get(2)?.mergedAt).toBeUndefined()
})

test('dates an observation after GitHub answers so a merge during the read is not in its future', async () => {
  let now = Date.parse('2026-01-01T00:00:00Z')
  const mergedAt = now + 1000
  const pulls = [pull(1, { state: 'MERGED', mergedAt: '2026-01-01T00:00:01Z' })]

  const state = world({
    repositories: {
      get 'team/app'() {
        now = mergedAt + 500

        return repository(pulls)
      },
    },
  })

  const { pullRequests } = await withGitHub(state, ({ service }) =>
    Effect.gen(function* () {
      const clock = Object.create(yield* Clock.Clock, {
        currentTimeMillis: { value: Effect.sync(() => now) },
      })

      return yield* service
        .observe(app, { branches: [], numbers: [1] })
        .pipe(Effect.provideService(Clock.Clock, clock))
    }),
  )

  expect(pullRequests.get(1)).toMatchObject({
    mergedAt: 1_767_225_601_000,
    observedAt: 1_767_225_601_500,
  })
})

test('reports the latest run of each check instead of a run that was replaced', async () => {
  const cancelled = run('validate', 'CANCELLED', '2026-12-01T10:00:00Z')
  const passed = run('validate', 'SUCCESS', '2026-12-01T10:05:00Z')
  const skipped = run('diagnose', 'SKIPPED', '2026-12-01T10:00:00Z')

  const state = world({
    repositories: {
      'team/app': repository([
        pull(1, checks([passed, cancelled, skipped])),
        pull(2, checks([passed, run('validate', 'FAILURE', '2026-12-01T10:09:00Z')])),
        pull(3, checks([passed, run('lint', null, '2026-12-01T10:00:00Z')])),
        pull(4),
      ]),
    },
  })

  const result = await observe(state, { numbers: [1, 2, 3, 4] })

  const found = [...result.pullRequests.values()]

  expect(found.map((item) => item.checks)).toEqual(['Passing', 'Failing', 'Pending', 'None'])

  expect(found[0]?.checkRuns).toEqual([
    {
      id: 'CR_validate',
      name: 'CI / validate',
      state: 'Passing',
      url: 'https://github.com/team/app/runs/validate',
      seconds: 0,
    },
    {
      id: 'CR_diagnose',
      name: 'CI / diagnose',
      state: 'Skipped',
      url: 'https://github.com/team/app/runs/diagnose',
      seconds: 0,
    },
  ])
})

test('says why a check that did not pass has no result', async () => {
  const state = world({
    repositories: {
      'team/app': repository([
        pull(
          1,
          checks([
            run('cancelled', 'CANCELLED', '2026-12-01T10:00:00Z'),
            run('approval', 'ACTION_REQUIRED', '2026-12-01T10:00:00Z'),
            run('failed', 'FAILURE', '2026-12-01T10:00:00Z'),
            { ...run('queued', null, '2026-12-01T10:00:00Z'), status: 'QUEUED' },
            { ...run('running', null, '2026-12-01T10:00:00Z'), status: 'IN_PROGRESS' },
          ]),
        ),
      ]),
    },
  })

  const result = await observe(state, { numbers: [1] })

  expect(
    result.pullRequests.get(1)?.checkRuns.map((check) => [check.name, check.state, check.reason]),
  ).toEqual([
    ['CI / cancelled', 'Failing', 'Cancelled'],
    ['CI / approval', 'Failing', 'ActionRequired'],
    ['CI / failed', 'Failing', undefined],
    ['CI / queued', 'Pending', 'Queued'],
    ['CI / running', 'Pending', undefined],
  ])
})

test('does not let a skipped run hide the result of a run that executed', async () => {
  const failed = run('validate', 'FAILURE', '2026-12-01T10:00:00Z')
  const skipped = run('validate', 'SKIPPED', '2026-12-01T10:05:00Z')
  const neutral = run('validate', 'NEUTRAL', '2026-12-01T10:06:00Z')

  const state = world({
    repositories: {
      'team/app': repository([
        pull(1, checks([failed, skipped, neutral])),
        pull(2, checks([skipped, failed])),
      ]),
    },
  })

  const result = await observe(state, { numbers: [1, 2] })

  expect([...result.pullRequests.values()].map((item) => item.checks)).toEqual([
    'Failing',
    'Failing',
  ])
})

const passing = (name: string) => run(name, 'SUCCESS', '2026-12-01T10:00:00Z')

test('reads the later pages of checks before it reports their state', async () => {
  const failed = run('late', 'FAILURE', '2026-12-01T10:00:00Z')

  const state = world({
    repositories: {
      'team/app': repository([
        pull(1, checks([passing('one')], [passing('two')], [passing('three')])),
        pull(2, checks([passing('one')], [passing('two')], [failed])),
      ]),
    },
  })

  const result = await observe(state, { numbers: [1, 2] })

  const found = [...result.pullRequests.values()]

  expect(found.map((item) => [item.checks, item.checkRuns.length])).toEqual([
    ['Passing', 3],
    ['Failing', 3],
  ])
})

test('claims neither success nor progress when checks remain after five pages', async () => {
  const pages = [2, 3, 4, 5, 6].map((page) => [passing(`page ${page}`)])

  const state = world({
    repositories: { 'team/app': repository([pull(1, checks([passing('page 1')], ...pages))]) },
  })

  const result = await observe(state, { numbers: [1] })

  expect(result.pullRequests.get(1)?.checks).toBe('None')

  expect(result.pullRequests.get(1)?.checkRuns).toHaveLength(5)
})

test('leaves out the checks of a commit that is not the head', async () => {
  const passed = checks([run('validate', 'SUCCESS', '2026-12-01T10:05:00Z')])

  const of = (oid: string) => ({
    commits: { nodes: passed.commits.nodes.map((node) => ({ commit: { ...node.commit, oid } })) },
  })

  const state = world({
    repositories: {
      'team/app': repository([pull(1, of(commit(1))), pull(2, of(commit(1)))]),
    },
  })

  const { pullRequests } = await observe(state, { numbers: [1, 2] })

  expect(pullRequests.get(1)).toMatchObject({ checks: 'Passing', checkRuns: [{}] })
  expect(pullRequests.get(2)).toMatchObject({ checks: 'None', checkRuns: [] })
})

const jobOf = (state: string | null, at: string, id: string, event: string) => ({
  ...run('test', state, at),
  checkSuite: {
    app: { slug: 'github-actions' },
    workflowRun: { event, workflow: { id, name: 'CI' } },
  },
})

test('keeps the jobs of workflows and events that share their names', async () => {
  const state = world({
    repositories: {
      'team/app': repository([
        pull(
          1,
          checks([
            jobOf('FAILURE', '2026-12-01T10:00:00Z', 'W_1', 'push'),
            jobOf('SUCCESS', '2026-12-01T10:05:00Z', 'W_1', 'push'),
            jobOf('FAILURE', '2026-12-01T10:01:00Z', 'W_2', 'push'),
            jobOf('SKIPPED', '2026-12-01T10:02:00Z', 'W_1', 'pull_request'),
          ]),
        ),
      ]),
    },
  })

  const { pullRequests } = await observe(state, { numbers: [1] })

  expect(pullRequests.get(1)?.checkRuns.map((check) => check.state)).toEqual([
    'Passing',
    'Failing',
    'Skipped',
  ])
})

test('does not read later pages with the cursor of another commit', async () => {
  const paged = checks([run('validate', 'SUCCESS', '2026-12-01T10:05:00Z')], [])

  const state = world({
    repositories: {
      'team/app': repository([
        pull(1, {
          ...paged,
          commits: {
            nodes: paged.commits.nodes.map((node) => ({
              commit: { ...node.commit, oid: commit(2) },
            })),
          },
        }),
      ]),
    },
  })

  const queries = await withGitHub(state, ({ service, calls }) =>
    Effect.andThen(service.observe(app, { branches: [], numbers: [1] }), calls),
  )

  expect(JSON.stringify(queries)).not.toContain('object(oid:')
})

test('reports when the merge queue last removed a pull request', async () => {
  const removed = { timelineItems: { nodes: [{ createdAt: '2026-01-01T00:00:01Z' }] } }

  const state = world({
    repositories: {
      'team/app': repository([pull(1, removed), pull(2, { timelineItems: { nodes: [] } })]),
    },
  })

  const { pullRequests } = await observe(state, { numbers: [1, 2] })

  expect(pullRequests.get(1)?.dequeuedAt).toBe(1_767_225_601_000)
  expect(pullRequests.get(2)?.dequeuedAt).toBeUndefined()
})

test('shows a native stack from the trunk with the state of each lower layer', async () => {
  const state = world({
    repositories: {
      'team/app': repository(
        [
          pull(1, { mergeable: 'CONFLICTING', isMergeQueueEnabled: true }),
          pull(2, { baseRefName: 'feat/1', mergeStateStatus: 'BLOCKED' }),
          pull(3, { baseRefName: 'feat/2' }),
        ],
        { stacks: [{ number: 7, base: 'main', pulls: [1, 2, 3] }] },
      ),
    },
  })

  const result = await observe(state, { branches: ['feat/3'] })

  const [found] = result.branches.get('feat/3') ?? []

  expect(found?.stack).toMatchObject({ source: 'Native', number: 7, base: 'main', position: 3 })

  expect(found?.stack?.layers.map(({ number, merge }) => [number, merge])).toEqual([
    [1, 'Conflict'],
    [2, 'Blocked'],
    [3, 'Clean'],
  ])

  expect(found?.usesQueue).toBe(true)
})

test('shows no stack when GitHub does not return one of the native layers', async () => {
  const state = world({
    repositories: {
      'team/app': repository([pull(2, { baseRefName: 'feat/1' })], {
        stacks: [{ number: 7, base: 'main', pulls: [9, 2] }],
      }),
    },
  })

  const result = await observe(state, { numbers: [2] })

  expect(result.pullRequests.get(2)?.stack).toBeNull()
})

test('infers a chain across branches and stops where it splits', async () => {
  const state = world({
    repositories: {
      'team/app': repository([
        pull(1),
        pull(2, { baseRefName: 'feat/1' }),
        pull(3, { baseRefName: 'feat/2' }),
        pull(4, { baseRefName: 'feat/3' }),
        pull(5, { baseRefName: 'feat/3' }),
      ]),
    },
  })

  const result = await observe(state, { numbers: [2] })

  expect(layers(result.pullRequests.get(2))).toEqual({
    source: 'Inferred',
    base: 'main',
    position: 2,
    numbers: [1, 2, 3],
  })
})

test('ends an inferred chain when the branches form a cycle', async () => {
  const state = world({
    repositories: {
      'team/app': repository([
        pull(1, { baseRefName: 'feat/2' }),
        pull(2, { baseRefName: 'feat/1' }),
      ]),
    },
  })

  const result = await observe(state, { numbers: [1] })

  expect(layers(result.pullRequests.get(1))).toMatchObject({ position: 2, numbers: [2, 1] })
})

test('does not stack a pull request on a release of the default branch', async () => {
  const state = world({
    repositories: {
      'team/app': repository([
        pull(1),
        pull(2, { headRefName: 'main', baseRefName: 'production' }),
      ]),
    },
  })

  const result = await observe(state, { numbers: [1, 2] })

  expect([...result.pullRequests.values()].map((found) => found.stack)).toEqual([null, null])
})

const fromFork = (number: number, login: string, fields = {}) =>
  pull(number, {
    headRefName: 'feat/x',
    headRepositoryOwner: { login },
    headRepository: { name: 'app', owner: { login } },
    isCrossRepository: true,
    ...fields,
  })

test('matches the branch of a fork in its parent and ignores the same branch of another fork', async () => {
  const state = world({
    repositories: {
      'me/app': repository(
        [
          fromFork(1, 'me', {
            state: 'CLOSED',
            isCrossRepository: false,
            updatedAt: '2026-12-09T00:00:00Z',
          }),
        ],
        { parent: 'team/app' },
      ),
      'team/app': repository([fromFork(2, 'Me'), fromFork(3, 'someone')]),
    },
  })

  const result = await observe(state, { branches: ['feat/x'] }, { owner: 'me', name: 'app' })

  expect(
    result.branches
      .get('feat/x')
      ?.map(({ owner, name, number, headRepository }) => [owner, name, number, headRepository]),
  ).toEqual([
    ['team', 'app', 2, { owner: 'Me', name: 'app' }],
    ['me', 'app', 1, { owner: 'me', name: 'app' }],
  ])
})

test('finds the open pull request of the fork behind newer ones with the same branch name', async () => {
  const others = Array.from({ length: 101 }, (_, index) => fromFork(index + 2, `other${index}`))

  const state = world({
    repositories: {
      'me/app': repository([], { parent: 'team/app' }),
      'team/app': repository([...others, fromFork(1, 'me')]),
    },
  })

  const result = await observe(state, { branches: ['feat/x'] }, { owner: 'me', name: 'app' })

  expect(result.branches.get('feat/x')?.map(({ owner, number }) => [owner, number])).toEqual([
    ['team', 1],
  ])
})

test('finds every open pull request of a branch when it must be the only one', async () => {
  const closed = [2, 3, 4, 5].map((number) =>
    pull(number, { headRefName: 'feat/x', state: 'CLOSED' }),
  )

  const state = world({
    repositories: {
      'team/app': repository([
        pull(6, { headRefName: 'feat/x' }),
        ...closed,
        pull(1, { headRefName: 'feat/x' }),
      ]),
    },
  })

  const { branches } = await observe(state, { branches: ['feat/x'], everyOpen: true })

  const open = branches.get('feat/x')?.filter((found) => found.state === 'Open')

  expect(open?.map(({ number }) => number).toSorted()).toEqual([1, 6])
})

test('gives no match for a branch with more open pull requests than it reads when it must be the only one', async () => {
  const others = Array.from({ length: 1000 }, (_, index) => fromFork(index + 2, `other${index}`))

  const state = world({
    repositories: {
      'me/app': repository([], { parent: 'team/app' }),
      'team/app': repository([fromFork(1, 'me'), ...others]),
    },
  })

  const target = { owner: 'me', name: 'app' }

  const unique = await observe(state, { branches: ['feat/x'], everyOpen: true }, target)

  const shown = await observe(state, { branches: ['feat/x'] }, target)

  expect(unique.branches.get('feat/x')).toBeUndefined()
  expect(shown.branches.get('feat/x')?.map(({ number }) => number)).toEqual([1])
})

test('marks the list of checks as incomplete when one cannot be read', async () => {
  const state = world({
    repositories: {
      'team/app': repository([pull(1, checks([passing('lint'), { __typename: 'Unknown' }]))]),
    },
  })

  const { pullRequests } = await observe(state, { numbers: [1] })

  expect(pullRequests.get(1)).toMatchObject({
    id: 'PR_1',
    checksIncomplete: true,
    checkRuns: [{ name: 'CI / lint', state: 'Passing' }],
  })
})

test('keeps the pull requests that resolve when another number does not', async () => {
  const state = world({ repositories: { 'team/app': repository([pull(1)]) } })

  const result = await observe(state, { branches: ['feat/1', 'feat/none'], numbers: [1, 999] })

  expect([...result.pullRequests.keys()]).toEqual([1])

  expect([...result.branches].map(([branch, found]) => [branch, found.length])).toEqual([
    ['feat/1', 1],
    ['feat/none', 0],
  ])
})

test('reads without stack fields once the repository rejects them', async () => {
  const state = world({ repositories: { 'team/app': repository([pull(1)]) }, stackless: true })

  const result = await withGitHub(state, ({ service, calls }) =>
    Effect.gen(function* () {
      const query = { branches: [], numbers: [1] }
      const first = yield* service.observe(app, query)
      const before = (yield* calls).length
      const second = yield* service.observe(app, query)
      const after = (yield* calls).length

      return {
        first: first.pullRequests.get(1)?.number,
        second: second.pullRequests.get(1)?.number,
        repeated: after - before,
      }
    }),
  )

  expect(result).toEqual({ first: 1, second: 1, repeated: 2 })
})

test('offers only the merge methods and rights that the viewer has', async () => {
  const state = world({
    repositories: { 'team/app': repository([pull(1)], { permission: 'TRIAGE' }) },
  })

  const result = await observe(state, { numbers: [1] })

  expect(result.pullRequests.get(1)).toMatchObject({
    canMerge: false,
    methods: ['Squash', 'Merge'],
  })
})

const holdFor = (answer: ReturnType<typeof reply>) =>
  withGitHub(world({ script: { query: [answer] } }), ({ service }) =>
    service.observe(app, { branches: [], numbers: [1] }).pipe(
      Effect.flip,
      Effect.map((failure) => failure.hold),
    ),
  )

const limitedBody = {
  data: { rateLimit: { resetAt: '2999-01-01T00:00:00Z' } },
  errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }],
}

test.each([
  [
    'a missing login',
    reply(4, '', 'To get started with GitHub CLI, please run:  gh auth login'),
    { reason: 'SignedOut', until: null },
  ],
  [
    'a rejected token',
    reply(1, { message: 'Bad credentials' }, 'gh: Bad credentials (HTTP 401)'),
    { reason: 'SignedOut', until: null },
  ],
  [
    'the primary rate limit',
    reply(1, limitedBody, 'gh: API rate limit exceeded'),
    { reason: 'RateLimited', until: Date.parse('2999-01-01T00:00:00Z') },
  ],
  [
    'the secondary rate limit',
    reply(
      1,
      { message: 'You have exceeded a secondary rate limit' },
      'gh: You have exceeded a secondary rate limit (HTTP 403)',
    ),
    { reason: 'RateLimited', until: null },
  ],
  [
    'an organization that requires SSO',
    reply(1, { message: 'Resource protected by SAML enforcement' }, 'gh: SAML (HTTP 403)'),
    { reason: 'Refused', until: null },
  ],
  [
    'a repository that the viewer cannot see',
    reply(1, {
      data: { repository: null },
      errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }],
    }),
    { reason: 'Refused', until: null },
  ],
  ['a lost network', offline, { reason: 'Offline', until: null }],
  ['a server error', reply(1, '<html></html>', 'gh: HTTP 502'), { reason: 'Offline', until: null }],
  ['an unreadable reply', reply(0, 'not json'), { reason: 'Offline', until: null }],
])('holds reads after %s', async (_, answer, hold) => {
  expect<unknown>(await holdFor(answer)).toEqual(hold)
})

test('holds reads when the GitHub CLI is not installed', async () => {
  const hold = await Effect.gen(function* () {
    const service = yield* GitHubPullRequests

    const failure = yield* Effect.flip(service.observe(app, { branches: [], numbers: [1] }))

    return failure.hold
  }).pipe(
    Effect.provide(
      GitHubPullRequests.make('/nonexistent/gh').pipe(Layer.provide(BunServices.layer)),
    ),
    Effect.runPromise,
  )

  expect(hold).toEqual({ reason: 'MissingCli', until: null })
})

test('sends the query to a real process on stdin and reads its failure from stderr', async () => {
  const sent = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-gh-' })
    const command = join(directory, 'gh')

    yield* fs.writeFileString(
      command,
      [
        '#!/bin/sh',
        'cd "$(dirname "$0")"',
        'echo "$@" > args',
        'cat > input',
        'echo "gh: Bad credentials (HTTP 401)" >&2',
        'exit 1',
      ].join('\n'),
      { mode: 0o755 },
    )

    const failure = yield* Effect.flatMap(GitHubPullRequests, (service) =>
      Effect.flip(service.observe(app, { branches: [], numbers: [1] })),
    ).pipe(Effect.provide(GitHubPullRequests.make(command)))

    return {
      hold: failure.hold,
      args: (yield* fs.readFileString(join(directory, 'args'))).trim(),
      input: yield* fs.readFileString(join(directory, 'input')),
    }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(sent.hold).toEqual({ reason: 'SignedOut', until: null })

  expect(sent.args).toBe('api graphql --hostname github.com --input -')

  expect(JSON.parse(sent.input)).toMatchObject({ variables: { owner: 'team', name: 'app' } })
})

const quota = (remaining: number, login = 'ana', resetAt = '2999-01-01T00:00:00Z') =>
  reply(1, {
    data: { viewer: { login }, rateLimit: { limit: 5000, remaining, resetAt } },
    errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }],
  })

test('reserves the last tenth of the newest GraphQL window until it resets', async () => {
  const resetsAt = Date.parse('2999-01-01T00:00:00Z')

  const replies = [quota(500), quota(499), quota(4000), quota(4000, 'ana', '2998-01-01T00:00:00Z')]

  const reserves = await withGitHub(world({ script: { query: replies } }), ({ service }) =>
    Effect.forEach(replies, () =>
      service.observe(app, { branches: [], numbers: [1] }).pipe(
        Effect.ignore,
        Effect.map(() => [service.reserve(resetsAt - 1), service.reserve(resetsAt)]),
      ),
    ),
  )

  const held = { reason: 'RateLimited', until: resetsAt, reserved: true } as const

  expect(reserves).toEqual([
    [null, null],
    [held, null],
    [held, null],
    [held, null],
  ])
})

const user = (login: string) => reply(0, { login })

test('keeps the reserve of one login away from another', async () => {
  const reserves = await withGitHub(
    world({ script: { query: [quota(10)], user: [user('bia'), user('ana')] } }),
    ({ service }) =>
      Effect.gen(function* () {
        yield* Effect.ignore(service.observe(app, { branches: [], numbers: [1] }))

        const before = service.reserve(0)

        yield* service.confirmAccount

        const switched = service.reserve(0)

        yield* service.confirmAccount

        return [before, switched, service.reserve(0)].map((hold) => hold?.reserved ?? false)
      }),
  )

  expect(reserves).toEqual([true, false, true])
})
