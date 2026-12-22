import type {
  PullRequest,
  PullRequestHold,
  ThreadEnvironment,
} from '@harness/contracts/pull-request'
import { Clock, Effect, Result } from 'effect'

import { repositoryKey } from './checkout-refs.ts'
import { GitHubPullRequests, PullRequestHostFailure } from './github-pull-requests.ts'
import type { PullRequestObservations } from './github-pull-requests.ts'
import type { PullRequestAudience } from './pull-request-audience.ts'
import type { PullRequestRepositories, Repository } from './pull-request-repositories.ts'
import { backedOff, readBlocked, readDue, readSoon, settled } from './pull-request-schedule.ts'
import type { ReadRequest } from './pull-request-schedule.ts'
import { pullRequestKey } from './pull-request-store.ts'
import type { PullRequestStore } from './pull-request-store.ts'
import { branchKey, readTargets } from './pull-request-targets.ts'
import type { ReadTarget } from './pull-request-targets.ts'
import type { ThreadCheckout } from './thread-checkouts.ts'
import { linkable } from './thread-pull-requests.ts'

export type Merge = NonNullable<ThreadEnvironment['merge']> & {
  readonly repository: string
  readonly layers: ReadonlyArray<number>
}

type Query = {
  readonly branches: ReadonlyArray<string>
  readonly numbers: ReadonlyArray<number>
}

type Sources = {
  readonly store: PullRequestStore
  readonly repositories: PullRequestRepositories
  readonly audience: PullRequestAudience
  readonly checkouts: () => ReadonlyArray<ThreadCheckout>
  readonly claims: (checkout: ThreadCheckout) => boolean
}

const unknown = { watched: false, urgent: false, activeAt: 0, ended: true }

const tracksBranch = (checkout: ThreadCheckout, state: Repository, branch: string) => {
  const { archivedAt, coordinator, head } = checkout

  return (
    archivedAt === null &&
    coordinator === null &&
    head?.headBranch === branch &&
    !head.onDefault &&
    head.repository !== null &&
    repositoryKey(head.repository) === state.key
  )
}

export const makePullRequestReads = Effect.fnUntraced(function* ({
  store,
  repositories,
  audience,
  checkouts,
  claims,
}: Sources) {
  const github = yield* GitHubPullRequests
  const scope = yield* Effect.scope
  const readAt = new Map<string, number>()
  const answered = new Set<string>()
  const requests = new Map<string, ReadRequest>()
  const generations = new Map<string, number>()
  const merges = new Map<string, Merge>()
  let generation = 0
  let limit: { readonly hold: PullRequestHold; readonly until: number } | undefined

  const limited = (now: number) => (limit !== undefined && limit.until > now ? limit.hold : null)

  const merging = ({ repository, number }: ReadTarget) =>
    number !== undefined &&
    [...merges.values()].some(
      (merge) =>
        merge.state === 'Running' &&
        merge.repository === repositoryKey(repository) &&
        merge.layers.includes(number),
    )

  const combined = (
    target: ReadTarget,
    watched: boolean,
    other: ReadTarget | undefined,
  ): ReadTarget => {
    const { facts } = target
    const known = other?.facts ?? unknown

    return {
      ...target,
      facts: {
        watched: watched || known.watched,
        urgent: merging(target) || facts.urgent || known.urgent,
        activeAt: Math.max(facts.activeAt ?? 0, known.activeAt ?? 0),
        ended: facts.ended && known.ended,
      },
    }
  }

  const targets = () => {
    const found = new Map<string, ReadTarget>()

    for (const checkout of checkouts()) {
      const watched = audience.watched().has(checkout.id)

      for (const target of readTargets(checkout, store)) {
        found.set(target.key, combined(target, watched, found.get(target.key)))
      }
    }

    return [...found.values()]
  }

  const readState = ({ key }: ReadTarget) => ({
    readAt: readAt.get(key),
    request: requests.get(key),
  })

  const failed = Effect.fnUntraced(function* (state: Repository, hold: PullRequestHold) {
    const now = yield* Clock.currentTimeMillis

    state.backoff = backedOff(state.backoff, hold, now)

    if (hold.reason === 'RateLimited' && hold.until !== null && hold.until > now) {
      limit = { hold, until: Math.max(hold.until, limit?.until ?? 0) }
    }

    audience.publish()
  })

  const observed = Effect.fnUntraced(function* (pullRequest: PullRequest, epoch: number) {
    const key = pullRequestKey(pullRequest)

    if ((generations.get(key) ?? 0) > epoch) {
      return false
    }

    yield* store.observe(pullRequest)

    readAt.set(key, yield* Clock.currentTimeMillis)

    return true
  })

  const link = Effect.fnUntraced(function* (
    { id, head }: ThreadCheckout,
    branch: string,
    pullRequest: PullRequest,
  ) {
    const saved = store.links(id).has(pullRequestKey(pullRequest))

    if (saved || !linkable(pullRequest, head?.head ?? null)) {
      return
    }

    const { owner, name, number } = pullRequest

    yield* store.save({
      thread: id,
      owner,
      name,
      number,
      source: 'Branch',
      branch,
      dismissed: 0,
      linkedAt: yield* Clock.currentTimeMillis,
    })
  })

  const matched = Effect.fnUntraced(function* (
    state: Repository,
    branch: string,
    found: ReadonlyArray<PullRequest>,
    epoch: number,
  ) {
    const followers =
      branch === state.defaultBranch
        ? []
        : checkouts().filter(
            (checkout) => tracksBranch(checkout, state, branch) && claims(checkout),
          )

    for (const pullRequest of found) {
      const repository = repositoryKey(pullRequest)

      if (repository !== state.key) {
        state.parents.add(repository)
      }

      if (yield* observed(pullRequest, epoch)) {
        yield* Effect.forEach(followers, (checkout) => link(checkout, branch, pullRequest), {
          discard: true,
        })
      }
    }
  })

  const apply = Effect.fnUntraced(function* (
    state: Repository,
    query: Query,
    epoch: number,
    result: PullRequestObservations,
  ) {
    state.backoff = settled

    state.defaultBranch = result.defaultBranch

    if (limited(yield* Clock.currentTimeMillis) === null) {
      limit = undefined
    }

    if (result.parent !== null) {
      state.parents.add(repositoryKey(result.parent))
    }

    for (const pullRequest of result.pullRequests.values()) {
      yield* observed(pullRequest, epoch)
    }

    for (const branch of query.branches) {
      yield* matched(state, branch, result.branches.get(branch) ?? [], epoch)
    }

    if (query.branches.includes(result.defaultBranch)) {
      audience.requestScan()
    }

    audience.publish()
  })

  const observe = Effect.fnUntraced(function* (state: Repository, query: Query) {
    const held = limited(yield* Clock.currentTimeMillis)

    if (held !== null) {
      return Result.fail(new PullRequestHostFailure({ hold: held }))
    }

    const epoch = ++generation
    const result = yield* Effect.result(github.observe(state.repository, query))

    for (const branch of query.branches) {
      answered.add(branchKey(state.key, branch))
    }

    yield* Effect.uninterruptible(
      Result.isFailure(result)
        ? failed(state, result.failure.hold)
        : apply(state, query, epoch, result.success),
    )

    return result
  })

  const read = (state: Repository) =>
    state.lock.withPermit(
      Effect.gen(function* () {
        state.queued = false

        const now = yield* Clock.currentTimeMillis
        const connected = audience.connected()
        const mine = targets().filter(({ repository }) => repositoryKey(repository) === state.key)

        const due = new Set(
          mine.filter((target) => readDue(target.facts, readState(target), connected, now)),
        )

        const manual = [...due].some(({ key }) => requests.get(key) === 'Manual')

        if (due.size === 0 || limited(now) !== null || readBlocked(state.backoff, manual, now)) {
          return
        }

        const selected = mine.filter(
          (target) => due.has(target) || readSoon(target.facts, readState(target), connected, now),
        )

        for (const { key } of selected) {
          requests.delete(key)

          readAt.set(key, now)
        }

        yield* observe(state, {
          branches: selected.flatMap(({ branch }) => (branch === undefined ? [] : [branch])),
          numbers: selected.flatMap(({ number }) => (number === undefined ? [] : [number])),
        })
      }),
    )

  const reading = (state: Repository) =>
    read(state).pipe(
      Effect.catchCause((cause) => Effect.logWarning('Could not save pull requests.', cause)),
      Effect.forkIn(scope),
    )

  const dispatch = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const connected = audience.connected()

    for (const target of limited(now) === null ? targets() : []) {
      const state = repositories.state(target.repository)

      if (
        !state.queued &&
        readDue(target.facts, readState(target), connected, now) &&
        !readBlocked(state.backoff, requests.get(target.key) === 'Manual', now)
      ) {
        state.queued = true

        yield* reading(state)
      }
    }
  })

  return {
    dispatch,
    reading,
    merges,
    failed,
    limit: () => limit?.hold ?? null,
    lookup: (state: Repository, number: number) =>
      state.lock.withPermit(observe(state, { branches: [], numbers: [number] })),
    discover: (state: Repository) =>
      state.lock.withPermit(
        Effect.suspend(() =>
          state.defaultBranch === undefined
            ? Effect.asVoid(observe(state, { branches: [], numbers: [] }))
            : Effect.void,
        ),
      ),
    want: (checkout: ThreadCheckout, request: ReadRequest) => {
      const wanted = readTargets(checkout, store)

      for (const { key } of wanted) {
        requests.set(key, request === 'Manual' ? request : (requests.get(key) ?? request))
      }

      return new Set(wanted.map(({ repository }) => repositories.state(repository)))
    },
    invalidate: (keys: ReadonlyArray<string>) => {
      for (const key of keys) {
        generations.set(key, ++generation)
      }
    },
    checked: (checkout: ThreadCheckout) =>
      checkout.read &&
      readTargets(checkout, store).every(
        ({ branch, key, facts }) => branch === undefined || facts.ended || answered.has(key),
      ),
  }
})
