import { expect, test } from 'bun:test'

import type { MergePullRequest } from '@harness/contracts/pull-request'
import { Clock, Duration, Effect, Fiber, Queue } from 'effect'
import { TestClock } from 'effect/testing'

import {
  commit,
  offline,
  pull,
  reply,
  repository,
  withGitHub,
  world,
} from './github-pull-requests.test-utils.ts'

type World = Parameters<typeof withGitHub>[0]

type Call = {
  readonly kind: string
  readonly path: string
  readonly input: unknown
  readonly token: string | undefined
}

const target = (number: number) => ({ owner: 'team', name: 'app', number })

const reads = new Set(['auth', 'query', 'GET'])

const writes = (calls: ReadonlyArray<Call>) =>
  calls.flatMap(({ kind, path, input }) => (reads.has(kind) ? [] : [{ kind, path, input }]))

const logins = (calls: ReadonlyArray<Call>) => ({
  resolved: calls.filter(({ kind }) => kind === 'auth').length,
  used: [
    ...new Set(calls.flatMap(({ kind, token }) => (kind === 'auth' ? [] : [`${kind} ${token}`]))),
  ],
})

const single = (fields = {}, script: World['script'] = {}) =>
  world({ repositories: { 'team/app': repository([pull(1, fields)]) }, script })

const stacked = (script: World['script'], top = {}, bottom = {}) =>
  world({
    repositories: {
      'team/app': repository([pull(1, bottom), pull(2, { baseRefName: 'feat/1', ...top })], {
        stacks: [{ number: 7, base: 'main', pulls: [1, 2] }],
      }),
    },
    script,
  })

const landing = (script: World['script'], top = {}) => stacked(script, top, { state: 'MERGED' })

type Confirmed = Omit<MergePullRequest, 'id' | 'queued'> & { readonly queued?: boolean }

const merge = (state: World, { queued = false, ...request }: Confirmed) =>
  withGitHub(state, ({ service, calls }) =>
    Effect.gen(function* () {
      const outcome = yield* service.merge({ ...request, queued }).pipe(
        Effect.match({
          onFailure: (failure) =>
            failure._tag === 'PullRequestError'
              ? { reason: failure.reason, detail: failure.detail }
              : { reason: failure.hold.reason, detail: '' },
          onSuccess: (start) => start.outcome,
        }),
      )

      return { outcome, writes: writes(yield* calls) }
    }),
  )

const accepted = reply(0, { data: { result: { pullRequest: { id: 'PR_1' } } } })

const enqueued = reply(0, { data: { result: { mergeQueueEntry: { id: 'MQE_1' } } } })

const pending = reply(0, { status: 'pending', details: { uuid: 'u-1' } })

test.each([
  [{ isDraft: true }, 'Pull request #1 is a draft.'],
  [{ mergeable: 'CONFLICTING' }, 'Pull request #1 has a merge conflict.'],
  [{ mergeStateStatus: 'BLOCKED' }, 'Pull request #1 is blocked by the repository rules.'],
  [{ mergeStateStatus: 'BEHIND' }, 'Pull request #1 is behind its base branch.'],
  [
    { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' },
    'GitHub is still checking pull request #1. Try again in a moment.',
  ],
])('sends no merge for a pull request that GitHub does not let through', async (fields, detail) => {
  const result = await merge(single(fields, { mergePullRequest: [accepted] }), {
    target: target(1),
    base: 'main',
    head: commit(1),
  })

  expect(result).toEqual({ outcome: { reason: 'Refused', detail }, writes: [] })
})

test('lets the merge queue decide about a blocked pull request', async () => {
  const queued = { isMergeQueueEnabled: true, mergeStateStatus: 'BLOCKED' }

  const result = await merge(single(queued, { enqueuePullRequest: [enqueued] }), {
    target: target(1),
    base: 'main',
    head: commit(1),
    queued: true,
  })

  expect(result.outcome).toBe('Queued')
})

test.each([
  ['the queue', true, false],
  ['a direct merge', false, true],
])(
  'sends no write after a confirmation of %s when the queue mode changed',
  async (_name, queued, isMergeQueueEnabled) => {
    const script = { mergePullRequest: [accepted], enqueuePullRequest: [enqueued] }

    const result = await merge(single({ isMergeQueueEnabled }, script), {
      target: target(1),
      base: 'main',
      head: commit(1),
      queued,
    })

    expect(result).toMatchObject({ outcome: { reason: 'Changed' }, writes: [] })
  },
)

test('sends no write for a stack with an open layer below the pull request', async () => {
  const result = await merge(stacked({ PUT: [pending] }), {
    target: target(2),
    base: 'main',
    head: commit(2),
  })

  expect(result).toMatchObject({ outcome: { reason: 'Unsupported' }, writes: [] })
})

test('sends no write when the pull request now targets another branch', async () => {
  const direct = await merge(single(), { target: target(1), base: 'next', head: commit(1) })

  const stack = await merge(landing({}), { target: target(2), base: 'feat/1', head: commit(2) })

  expect([direct, stack]).toMatchObject([
    { outcome: { reason: 'Changed' }, writes: [] },
    { outcome: { reason: 'Changed' }, writes: [] },
  ])
})

test('reads a stack again before it merges and refuses a layer that opened again', async () => {
  const state = {
    ...landing({ PUT: [pending] }),
    drift: { from: 2, pull: 1, fields: { state: 'OPEN' } },
  }

  const result = await merge(state, { target: target(2), base: 'main', head: commit(2) })

  expect(result).toMatchObject({ outcome: { reason: 'Unsupported' }, writes: [] })
})

test('sends no write when a head moved since the person saw it', async () => {
  const stale = commit(99)

  const result = await withGitHub(single({ isDraft: true }), ({ service, calls }) =>
    Effect.gen(function* () {
      const merged = yield* Effect.flip(
        service.merge({ target: target(1), base: 'main', head: stale, queued: false }),
      )

      const ready = yield* Effect.flip(service.markReady(target(1), stale))

      return {
        reasons: [merged, ready].map((failure) =>
          failure._tag === 'PullRequestError' ? failure.reason : failure.hold.reason,
        ),
        writes: writes(yield* calls),
      }
    }),
  )

  expect(result).toEqual({ reasons: ['Changed', 'Changed'], writes: [] })
})

test('merges one pull request with the head that the person saw', async () => {
  const result = await merge(single({}, { mergePullRequest: [accepted] }), {
    target: target(1),
    base: 'main',
    head: commit(1),
  })

  expect(result.outcome).toBe('Merged')

  expect(result.writes).toMatchObject([
    {
      kind: 'mergePullRequest',
      input: {
        variables: {
          input: { pullRequestId: 'PR_1', expectedHeadOid: commit(1), mergeMethod: 'SQUASH' },
        },
      },
    },
  ])
})

test('adds the pull request to the merge queue when the base requires one', async () => {
  const result = await merge(
    single({ isMergeQueueEnabled: true }, { enqueuePullRequest: [enqueued] }),
    { target: target(1), base: 'main', method: 'Merge', head: commit(1), queued: true },
  )

  expect(result.outcome).toBe('Queued')

  expect(result.writes[0]?.input).toMatchObject({
    variables: { input: { pullRequestId: 'PR_1', expectedHeadOid: commit(1) } },
  })

  expect(JSON.stringify(result.writes[0]?.input)).not.toContain('mergeMethod')
})

test('reports no queued pull request for a reply without a queue entry', async () => {
  const empty = reply(0, { data: { result: { mergeQueueEntry: null } } })

  const result = await merge(
    single({ isMergeQueueEnabled: true }, { enqueuePullRequest: [empty] }),
    { target: target(1), base: 'main', head: commit(1), queued: true },
  )

  expect(result.outcome).toMatchObject({ reason: 'Refused' })

  expect(result.writes).toHaveLength(1)
})

test.each([
  [false, { sha: commit(2), merge_action: 'direct_merge', merge_method: 'merge' }],
  [true, { sha: commit(2), merge_action: 'merge_queue' }],
])('merges the last open layer of a native stack with queue %p', async (queued, input) => {
  const result = await merge(landing({ PUT: [pending] }, { isMergeQueueEnabled: queued }), {
    target: target(2),
    base: 'main',
    method: 'Merge',
    head: commit(2),
    queued,
  })

  expect(result).toEqual({
    outcome: 'Started',
    writes: [{ kind: 'PUT', path: 'repos/team/app/pulls/2/merge-async', input }],
  })
})

test('reports a stack merge as unsupported when GitHub has no endpoint for it', async () => {
  const missing = reply(1, { message: 'Not Found' }, 'gh: Not Found (HTTP 404)')

  const result = await merge(landing({ PUT: [missing] }), {
    target: target(2),
    base: 'main',
    head: commit(2),
  })

  expect(result.outcome).toMatchObject({ reason: 'Unsupported' })
})

test('gives the reason of GitHub on one line when it refuses a merge', async () => {
  const refusal = reply(1, {
    data: { result: null },
    errors: [{ type: 'UNPROCESSABLE', message: 'Required status check\n  is expected.' }],
  })

  const result = await merge(single({}, { mergePullRequest: [refusal] }), {
    target: target(1),
    base: 'main',
    head: commit(1),
  })

  expect(result.outcome).toEqual({
    reason: 'Refused',
    detail: 'Required status check is expected.',
  })
})

test('does not take over a stack merge that somebody else started', async () => {
  const underway = reply(
    1,
    { status: 'pending', details: { uuid: 'u-other' } },
    'gh: Conflict (HTTP 409)',
  )

  const result = await merge(landing({ PUT: [underway] }), {
    target: target(2),
    base: 'main',
    head: commit(2),
  })

  expect(result.outcome).toEqual({
    reason: 'Refused',
    detail: 'GitHub is already merging this pull request. Check it on GitHub.',
  })
})

const lostMerge = (lost: ReturnType<typeof reply>) =>
  merge(single({}, { mergePullRequest: [lost] }), {
    target: target(1),
    base: 'main',
    head: commit(1),
  })

test('asks the person to check after a lost reply and sends no second merge', async () => {
  const result = await lostMerge(offline)

  expect(result.outcome).toMatchObject({ reason: 'Refused' })

  expect(result.writes).toHaveLength(1)
})

test('confirms a merge whose reply was lost by reading the pull request again', async () => {
  const result = await lostMerge({ ...offline, merges: 1 })

  expect(result.outcome).toBe('Merged')

  expect(result.writes).toHaveLength(1)
})

test.each([
  ['head', { headRefOid: commit(9) }],
  ['base', { baseRefName: 'next' }],
])('does not confirm a lost merge against another %s', async (_name, fields) => {
  const state = {
    ...single({}, { mergePullRequest: [{ ...offline, merges: 1 }] }),
    drift: { from: 1, pull: 1, fields },
  }

  const result = await merge(state, { target: target(1), base: 'main', head: commit(1) })

  expect(result.outcome).toMatchObject({ reason: 'Refused' })

  expect(result.writes).toHaveLength(1)
})

const followStack = (polls: World['script'][string], expectedPolls: number, elapsed = 0) =>
  withGitHub(landing({ PUT: [pending], GET: polls }), ({ service, calls }) =>
    Effect.gen(function* () {
      const clock = yield* TestClock.make()
      const sleeps = yield* Queue.unbounded<number>()

      let skew = 0

      const announced: Clock.Clock = {
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + skew,
        currentTimeMillis: Effect.sync(() => clock.currentTimeMillisUnsafe() + skew),
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
        currentTimeNanos: clock.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        sleep: (duration) =>
          Duration.toMillis(duration) <= 10_000
            ? Queue.offer(sleeps, Duration.toMillis(duration)).pipe(
                Effect.andThen(clock.sleep(duration)),
              )
            : clock.sleep(duration),
      }

      const start = yield* service.merge({
        target: target(2),
        base: 'main',
        head: commit(2),
        queued: false,
      })

      if (!('completion' in start)) {
        return yield* Effect.die('The merge did not start')
      }

      const following = yield* start.completion.pipe(
        Effect.match({
          onFailure: (failure) =>
            failure._tag === 'PullRequestError' ? failure.reason : failure.hold.reason,
          onSuccess: (outcome) => outcome,
        }),
        Effect.provideService(Clock.Clock, announced),
        Effect.forkChild,
      )

      const delays: Array<number> = []

      for (let poll = 0; poll < expectedPolls; poll += 1) {
        const delay = yield* Queue.take(sleeps)

        delays.push(delay)

        skew = elapsed

        yield* clock.adjust(delay)
      }

      const outcome = yield* Fiber.join(following)

      return { outcome, delays, logins: logins(yield* calls) }
    }),
  )

test('follows a stack merge through failed reads until GitHub finishes', async () => {
  const badGateway = reply(1, '', 'gh: HTTP 502')
  const merged = reply(0, { status: 'merged', details: {} })

  const result = await followStack([offline, badGateway, pending, pending, merged], 5)

  expect<unknown>(result).toMatchObject({
    outcome: 'Merged',
    delays: [1000, 2000, 4000, 8000, 10_000],
  })
})

test('stops following a stack merge five minutes after it started', async () => {
  const result = await followStack([pending], 4, 290_000)

  expect<unknown>(result).toMatchObject({ outcome: 'Refused', delays: [1000, 2000, 4000, 8000] })
})

test('keeps one GitHub login for the reads, the write and the polling of a merge', async () => {
  const result = await followStack([reply(0, { status: 'merged', details: {} })], 1)

  expect(result.logins).toEqual({
    resolved: 1,
    used: ['query fixture-token-1', 'PUT fixture-token-1', 'GET fixture-token-1'],
  })
})

test('sends no write when the GitHub CLI has no token', async () => {
  const signedOut = reply(1, '', 'no oauth token found for github.com')

  const result = await merge(single({}, { auth: [signedOut], mergePullRequest: [accepted] }), {
    target: target(1),
    base: 'main',
    head: commit(1),
  })

  expect(result).toEqual({ outcome: { reason: 'SignedOut', detail: '' }, writes: [] })
})

test('marks a draft as ready and leaves a ready pull request alone', async () => {
  const ready = reply(0, { data: { result: { pullRequest: { id: 'PR_1' } } } })

  const marked = (isDraft: boolean) =>
    withGitHub(
      single({ isDraft }, { markPullRequestReadyForReview: [ready] }),
      ({ service, calls }) =>
        service.markReady(target(1), commit(1)).pipe(Effect.andThen(Effect.map(calls, logins))),
    )

  expect(await marked(true)).toEqual({
    resolved: 1,
    used: ['query fixture-token-1', 'markPullRequestReadyForReview fixture-token-1'],
  })

  expect(await marked(false)).toEqual({ resolved: 1, used: ['query fixture-token-1'] })
})
