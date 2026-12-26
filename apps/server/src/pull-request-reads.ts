import type { ThreadId } from '@harness/contracts/ids'
import type {
  PullRequest,
  PullRequestHold,
  PullRequestTarget,
  ThreadEnvironment,
} from '@harness/contracts/pull-request'
import type { PullRequestDetail } from '@harness/contracts/pull-request-detail'
import { Clock, Effect, Fiber, Result, Semaphore } from 'effect'

import { repositoryKey } from './checkout-refs.ts'
import { GitHubPullRequests, PullRequestHostFailure } from './github-pull-requests.ts'
import type { PullRequestObservations } from './github-pull-requests.ts'
import type { PullRequestAudience } from './pull-request-audience.ts'
import type { ObserveQuery } from './pull-request-lookup.ts'
import type { PullRequestRepositories, Repository } from './pull-request-repositories.ts'
import { backedOff, readBlocked, readDue, readSoon, settled } from './pull-request-schedule.ts'
import type { ReadState } from './pull-request-schedule.ts'
import { pullRequestKey } from './pull-request-store.ts'
import type { PullRequestStore } from './pull-request-store.ts'
import { branchKey, readTargets } from './pull-request-targets.ts'
import type { ReadTarget } from './pull-request-targets.ts'
import type { RemoteCommand } from './remote-commands.ts'
import type { ThreadCheckout } from './thread-checkouts.ts'
import { currentPullRequest, linkable, stateWithin } from './thread-pull-requests.ts'

export type Merge = NonNullable<ThreadEnvironment['merge']> & { readonly repository: string }

type Sources = {
  readonly store: PullRequestStore
  readonly repositories: PullRequestRepositories
  readonly audience: PullRequestAudience
  readonly checkouts: () => ReadonlyArray<ThreadCheckout>
  readonly claims: (checkout: ThreadCheckout) => boolean
}

const unknown = { watched: false, urgent: false, activeAt: 0, ended: true }

const unasked: ReadonlySet<string> = new Set()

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
  const answered = new Map<string, boolean>()
  const requests = new Map<string, 'Auto'>()
  const mergeTimes = new Set<string>()
  const floors = new Map<string, number>()
  const merges = new Map<string, Merge>()
  const publishing = yield* Semaphore.make(1)
  const lapses = new Set<number>()
  let latestEpoch = 0
  let limit: PullRequestHold | undefined

  const limited = (now: number) => (limit !== undefined && (limit.until ?? 0) > now ? limit : null)

  const announceLapses = (now: number) => {
    const passed = [...lapses].filter((until) => until <= now)

    for (const until of passed) {
      lapses.delete(until)
    }

    if (passed.length > 0) {
      audience.publish()
    }
  }

  const merging = ({ repository, number }: ReadTarget) =>
    number !== undefined &&
    [...merges.values()].some(
      (merge) =>
        merge.state === 'Running' &&
        merge.repository === repositoryKey(repository) &&
        merge.number === number,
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

  const readState = ({ key }: ReadTarget, asked: ReadonlySet<string>): ReadState => ({
    readAt: readAt.get(key),
    request: asked.has(key) ? 'Manual' : requests.get(key),
    mergeTime: mergeTimes.has(key),
  })

  const failed = Effect.fnUntraced(function* (state: Repository, hold: PullRequestHold) {
    const now = yield* Clock.currentTimeMillis

    state.backoff = backedOff(state.backoff, hold, now)

    if (hold.until !== null && hold.until > now) {
      lapses.add(hold.until)

      if (hold.reason === 'RateLimited' && hold.until > (limit?.until ?? 0)) {
        limit = hold
      }
    }

    audience.publish()
  })

  const observed = Effect.fnUntraced(
    function* (pullRequest: PullRequest, epoch: number) {
      const key = pullRequestKey(pullRequest)

      if ((floors.get(key) ?? 0) > epoch) {
        return false
      }

      yield* store.observe(pullRequest)

      if (pullRequest.state !== 'Merged' || pullRequest.mergedAt !== undefined) {
        mergeTimes.delete(key)
      }

      floors.set(key, Math.max(epoch, floors.get(key) ?? 0))

      readAt.set(key, yield* Clock.currentTimeMillis)

      return true
    },
    (effect) => publishing.withPermit(effect),
  )

  const observedLayers = Effect.fnUntraced(
    function* ({ owner, name, number, stack, observedAt }: PullRequest, epoch: number) {
      for (const layer of stack?.layers ?? []) {
        const target = { owner, name, number: layer.number }
        const key = pullRequestKey(target)
        const saved = store.observation(target)

        if (layer.number === number || !saved || (floors.get(key) ?? 0) >= epoch) {
          continue
        }

        const sameChecks = layer.checks === saved.checks

        yield* store.observe({
          ...saved,
          ...layer,
          checkRuns: sameChecks ? saved.checkRuns : [],
          observedAt,
        })

        floors.set(key, epoch)

        if (!sameChecks) {
          requests.getOrInsert(key, 'Auto')
        }
      }
    },
    (effect) => publishing.withPermit(effect),
  )

  const record = <E>(read: Effect.Effect<PullRequestDetail, E>) =>
    Effect.gen(function* () {
      const epoch = ++latestEpoch
      const detail = yield* read
      const { pullRequest } = detail

      yield* observed(pullRequest, epoch).pipe(
        Effect.andThen(observedLayers(pullRequest, epoch)),
        Effect.catchCause((cause) => Effect.logWarning('Could not save a pull request.', cause)),
        Effect.uninterruptible,
      )

      audience.publish()

      return { ...detail, pullRequest: store.observation(pullRequest) ?? pullRequest }
    })

  const noticed = ({ number, ...repository }: PullRequestTarget, state: PullRequest['state']) => {
    const differing = targets().filter((target) => {
      if (
        target.number === undefined ||
        repositoryKey(target.repository) !== repositoryKey(repository)
      ) {
        return false
      }

      const holder = currentPullRequest({ ...repository, number: target.number }, store)

      const shown = holder && stateWithin(holder, number)

      return shown !== undefined && shown !== state
    })

    for (const { key } of differing) {
      requests.getOrInsert(key, 'Auto')
    }

    if (differing.length > 0) {
      audience.wake()
    }
  }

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
      if (yield* observed(pullRequest, epoch)) {
        yield* Effect.forEach(followers, (checkout) => link(checkout, branch, pullRequest), {
          discard: true,
        })
      }
    }
  })

  const apply = Effect.fnUntraced(function* (
    state: Repository,
    query: ObserveQuery,
    epoch: number,
    result: PullRequestObservations,
  ) {
    state.backoff = settled

    state.canonical = result.repository

    state.defaultBranch = result.defaultBranch

    state.parent = result.parent === null ? undefined : repositoryKey(result.parent)

    for (const pullRequest of result.pullRequests.values()) {
      yield* observed(pullRequest, epoch)
    }

    for (const branch of query.branches) {
      yield* matched(state, branch, result.branches.get(branch) ?? [], epoch)
    }

    const found = [...result.pullRequests.values(), ...[...result.branches.values()].flat()]

    yield* Effect.forEach(found, (pullRequest) => observedLayers(pullRequest, epoch), {
      discard: true,
    })

    if (
      query.branches.includes(result.defaultBranch) ||
      repositoryKey(result.repository) !== state.key
    ) {
      audience.requestScan()
    }

    audience.publish()
  })

  const observe = Effect.fnUntraced(function* (state: Repository, query: ObserveQuery) {
    const held = limited(yield* Clock.currentTimeMillis)

    if (held !== null) {
      return Result.fail(new PullRequestHostFailure({ hold: held }))
    }

    const epoch = ++latestEpoch
    const result = yield* Effect.result(github.observe(state.repository, query))

    for (const branch of query.branches) {
      answered.set(branchKey(state.key, branch), false)
    }

    yield* Effect.uninterruptible(
      Result.isFailure(result)
        ? failed(state, result.failure.hold)
        : apply(state, query, epoch, result.success),
    )

    if (Result.isSuccess(result)) {
      for (const branch of result.success.branches.keys()) {
        answered.set(branchKey(state.key, branch), true)
      }
    }

    return result
  })

  const read = (state: Repository, asked = unasked) =>
    state.lock.withPermit(
      Effect.gen(function* () {
        state.queued = false

        const now = yield* Clock.currentTimeMillis
        const connected = audience.connected()
        const mine = targets().filter(({ repository }) => repositoryKey(repository) === state.key)

        const due = new Set(
          mine.filter((target) => readDue(target.facts, readState(target, asked), connected, now)),
        )

        if (due.size === 0) {
          return
        }

        const manual = [...due].some(({ key }) => asked.has(key))
        const blocked = readBlocked(state.backoff, manual, now) ? state.backoff.hold : null
        const held = limited(now) ?? blocked

        if (held !== null) {
          return yield* new PullRequestHostFailure({ hold: held })
        }

        const selected = mine.filter(
          (target) =>
            due.has(target) || readSoon(target.facts, readState(target, asked), connected, now),
        )

        for (const { key } of selected) {
          requests.delete(key)

          mergeTimes.delete(key)

          readAt.set(key, now)
        }

        const result = yield* observe(state, {
          branches: selected.flatMap(({ branch }) => (branch === undefined ? [] : [branch])),
          numbers: selected.flatMap(({ number }) => (number === undefined ? [] : [number])),
        })

        yield* Effect.fromResult(result)
      }),
    )

  const reading = (state: Repository, asked = unasked) =>
    read(state, asked).pipe(
      Effect.as(true),
      Effect.catchTag('PullRequestHostFailure', () => Effect.succeed(false)),
      Effect.catchCause((cause) =>
        Effect.as(Effect.logWarning('Could not save pull requests.', cause), false),
      ),
      Effect.forkIn(scope),
    )

  const refresh = Effect.fnUntraced(function* (checkout: ThreadCheckout) {
    const wanted = readTargets(checkout, store)
    const asked = new Set(wanted.map(({ key }) => key))
    const states = new Set(wanted.map(({ repository }) => repositories.state(repository)))
    const fibers = yield* Effect.forEach(states, (state) => reading(state, asked))

    return (yield* Fiber.joinAll(fibers)).every(Boolean)
  })

  const dispatch = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const connected = audience.connected()

    announceLapses(now)

    for (const target of limited(now) === null ? targets() : []) {
      const state = repositories.state(target.repository)

      if (
        !state.queued &&
        readDue(target.facts, readState(target, unasked), connected, now) &&
        !readBlocked(state.backoff, false, now)
      ) {
        state.queued = true

        yield* reading(state)
      }
    }
  })

  return {
    dispatch,
    refresh,
    merges,
    failed,
    limit: limited,
    lookup: (state: Repository, number: number) =>
      state.lock.withPermit(observe(state, { branches: [], numbers: [number] })),
    discover: (state: Repository) =>
      state.lock.withPermit(
        observe(state, { branches: [], numbers: [] }).pipe(Effect.flatMap(Effect.fromResult)),
      ),
    record,
    noticed,
    want: (checkout: ThreadCheckout, reach: RemoteCommand['reach']) => {
      for (const { key, facts } of readTargets(checkout, store)) {
        if (reach !== 'OpenInProject' || !facts.ended) {
          requests.getOrInsert(key, 'Auto')
        }
      }
    },
    requestMergeTime: (id: ThreadId) => {
      for (const [key, link] of store.links(id)) {
        if (link.dismissed || link.source !== 'Manual' || mergeTimes.has(key)) {
          continue
        }

        const snapshot = store.observation(link)

        if (snapshot?.state === 'Merged' && snapshot.mergedAt === undefined) {
          mergeTimes.add(key)

          audience.wake()
        }
      }
    },
    invalidate: (keys: ReadonlyArray<string>) => {
      for (const key of keys) {
        floors.set(key, ++latestEpoch)
      }
    },
    checked: (checkout: ThreadCheckout, requireSuccess = false) =>
      checkout.read &&
      readTargets(checkout, store).every(
        ({ branch, key, facts }) =>
          branch === undefined ||
          (requireSuccess ? (answered.get(key) ?? facts.ended) : facts.ended || answered.has(key)),
      ),
  }
})
