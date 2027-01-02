import type { ThreadId } from '@harness/contracts/ids'
import type { PullRequest, ThreadEnvironment } from '@harness/contracts/pull-request'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Cause, Clock, Effect, Layer, RcMap, Stream } from 'effect'

import type { ExecutionActivity } from './execution-count.ts'
import { legacyBadge } from './legacy-pull-request-badge.ts'
import { makePullRequestActions } from './pull-request-actions.ts'
import { makeCheckoutWatches } from './pull-request-checkout-watch.ts'
import { makePullRequestFeed } from './pull-request-feed.ts'
import { makePullRequestSearch } from './pull-request-search.ts'
import { pullRequestKey } from './pull-request-store.ts'
import { makePullRequestSync } from './pull-request-sync.ts'
import { PullRequests } from './pull-requests.ts'
import { pace } from './thread-changes.ts'
import type { makeInbox } from './thread-changes.ts'
import type { ThreadCheckout } from './thread-checkouts.ts'
import { ThreadExecution } from './thread-execution.ts'
import {
  badgeOf,
  followedPullRequests,
  landedCheckout,
  layerThreads,
  shownMerge,
  shownPullRequests,
  unlandedChanges,
} from './thread-pull-requests.ts'

type Inbox = Effect.Success<typeof makeInbox>

const coalescing = 150_000_000n

const sameCheckout = (
  checkout: ThreadCheckout,
  { cwd, branch, commit }: Parameters<PullRequests['Service']['completionReady']>[1],
) => checkout.cwd === cwd && checkout.branch === branch && (checkout.head?.head ?? null) === commit

const follow = <A, E>(inbox: Inbox, compose: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const budget = pace(yield* Clock.Clock, coalescing)

    inbox.wake('Interactive')

    return Stream.fromEffectRepeat(
      inbox
        .takeAfter(() => budget.remaining())
        .pipe(Effect.tap(Effect.sync(budget.mark)), Effect.andThen(compose)),
    ).pipe(Stream.changes)
  })

const makePullRequests = (database: string, activity: ExecutionActivity) =>
  Effect.gen(function* () {
    const sync = yield* makePullRequestSync(database, activity)
    const execution = yield* ThreadExecution
    const watches = yield* makeCheckoutWatches(sync, execution.changes)
    const actions = yield* makePullRequestActions(sync)
    const search = yield* makePullRequestSearch(sync)

    yield* Effect.forkScoped(sync.run)

    execution.watches?.connect(makePullRequestFeed(sync))

    yield* Effect.acquireRelease(
      Effect.sync(() => execution.remoteCommands.subscribe(sync.commandEnded)),
      (unsubscribe) => Effect.sync(unsubscribe),
    )

    const holdOf = (repositories: Parameters<typeof sync.repositories.holdOf>[0], now: number) =>
      (repositories.some(Boolean) ? sync.reads.limit(now) : null) ??
      sync.repositories.holdOf(repositories, now)

    const stale = (pullRequests: ReadonlyArray<PullRequest>, now: number) =>
      holdOf(pullRequests, now) !== null

    const badged = Effect.map(Clock.currentTimeMillis, (now) =>
      sync.checkouts
        .list()
        .filter(({ coordinator }) => coordinator === null)
        .toSorted((left, right) => left.id.localeCompare(right.id))
        .flatMap((checkout) => {
          const shown = shownPullRequests(checkout, sync.store)
          const pullRequests = shown.map(({ pullRequest }) => pullRequest)

          return badgeOf(checkout.id, shown, stale(pullRequests, now)).flatMap((badge) =>
            pullRequests.slice(0, 1).map((pullRequest) => ({ badge, pullRequest })),
          )
        }),
    )

    const followed = Effect.map(Clock.currentTimeMillis, (now) =>
      followedPullRequests(
        sync.checkouts.list(),
        [...sync.audience.awaited()].map(sync.canonical),
        sync.store,
        (entry) => stale([entry], now),
      ),
    )

    const published = <A, E>(compose: Effect.Effect<A, E>) =>
      Stream.unwrap(Effect.flatMap(sync.audience.subscribe(), (inbox) => follow(inbox, compose)))

    const environment = (
      id: ThreadId,
      watch: Effect.Success<ReturnType<typeof session>>,
      watchDiff: boolean,
    ) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        const checkout = sync.checkouts.find(id)

        if (checkout === undefined) {
          return Effect.fail(new WorkspaceError({ reason: 'NotFound' }))
        }

        const shown = checkout.coordinator === null ? shownPullRequests(checkout, sync.store) : []

        const { changes, restack, diffRevision, cwd } = watch.view(watchDiff)
        const checkouts = sync.checkouts.list()

        return Effect.succeed({
          id,
          cwd: checkout.cwd,
          worktree: checkout.cwd !== checkout.project,
          branch: checkout.branch,
          repository: checkout.head?.repository ?? null,
          changes: unlandedChanges(changes, shown),
          diffRevision:
            watchDiff && shown.length === 0 && cwd === checkout.cwd ? diffRevision : null,
          pullRequests: shown.map(({ source, current, pullRequest }, index) => ({
            source,
            current,
            pullRequest,
            restack:
              index === 0 && restack?.key === pullRequestKey(pullRequest) ? restack.value : null,
            layerThreads: layerThreads(checkout, pullRequest, checkouts),
          })),
          checked: sync.reads.checked(checkout),
          merge: shownMerge([...sync.reads.merges.values()], shown),
          hold: holdOf(
            [checkout.head?.repository, ...shown.map(({ pullRequest }) => pullRequest)],
            now,
          ),
        } satisfies ThreadEnvironment)
      })

    const session = (id: ThreadId) => RcMap.get(watches, id)

    return {
      badges: published(Effect.map(badged, (entries) => entries.map(({ badge }) => badge))),
      legacyBadges: published(
        Effect.map(badged, (entries) =>
          entries.map(({ badge, pullRequest }) => legacyBadge(badge, pullRequest)),
        ),
      ),
      followed: published(followed),
      noticed: sync.reads.noticed,
      requestMergeTime: sync.reads.requestMergeTime,
      completionReady: (id, expected, snapshots, now) => {
        const checkout = sync.checkouts.find(id)

        if (!checkout || !sameCheckout(checkout, expected) || !sync.reads.checked(checkout, true)) {
          return false
        }

        const links = [...sync.store.links(id).values()].filter(({ dismissed }) => !dismissed)
        const repositories = [checkout.head?.repository, ...links]

        return (
          (expected.commit !== null || links.length === 0) &&
          (!expected.unpublished || landedCheckout(checkout, snapshots)) &&
          holdOf(repositories, now) === null &&
          !links.some((link) => sync.reads.merges.has(pullRequestKey(link)))
        )
      },
      watch: (id, watchDiff = false) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const inbox = yield* sync.audience.subscribe(id)

            yield* sync.checkouts.checkout(id)

            const watch = yield* session(id)

            yield* watch.listen(() => inbox.wake('Interactive'), watchDiff)

            return yield* follow(inbox, environment(id, watch, watchDiff))
          }),
        ),
      ...actions,
      search,
    } satisfies PullRequests['Service']
  })

export const pullRequestsLayer = (database: string, activity: ExecutionActivity) =>
  Layer.unwrap(
    makePullRequests(database, activity).pipe(
      Effect.map((service) => Layer.succeed(PullRequests, service)),
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning('Pull requests are disabled.', cause).pipe(
              Effect.as(PullRequests.readOnly()),
            ),
      ),
    ),
  )
