import type { ThreadId } from '@harness/contracts/ids'
import type { LinkedPullRequest } from '@harness/contracts/pull-request'
import { Clock, Duration, Effect, Equal, FiberHandle, Option, RcMap } from 'effect'

import { readCheckoutSnapshot } from './checkout-changes.ts'
import type { CheckoutRead } from './checkout-changes.ts'
import { checkoutDiffRevision } from './checkout-diff-revision.ts'
import { comparisonOf } from './checkout-diff-source.ts'
import { makeRestackReader } from './pull-request-restack.ts'
import { pullRequestKey } from './pull-request-store.ts'
import type { PullRequestSync } from './pull-request-sync.ts'
import { pace } from './thread-changes.ts'
import type { ThreadChanges } from './thread-changes.ts'
import { shownPullRequests } from './thread-pull-requests.ts'

type CheckoutView = {
  readonly changes: CheckoutRead | null
  readonly diffRevision: string | null
  readonly cwd: string | null
  readonly restack: { readonly key: string; readonly value: LinkedPullRequest['restack'] } | null
}

const readInterval = 2_000_000_000n
const refreshInterval = 15_000_000_000n

export const makeCheckoutWatches = (sync: PullRequestSync, changes: ThreadChanges) => {
  const restackOf = makeRestackReader()

  const restack = Effect.fnUntraced(function* (id: ThreadId) {
    const checkout = sync.checkouts.find(id)

    if (checkout === undefined || checkout.coordinator !== null || !checkout.head) {
      return null
    }

    const { head, remote } = checkout.head
    const [shown] = shownPullRequests(checkout, sync.store)

    if (shown?.current !== true || head === null || remote === null) {
      return null
    }

    return {
      key: pullRequestKey(shown.pullRequest),
      value: yield* restackOf(shown.pullRequest, { cwd: checkout.cwd, head, remote }),
    }
  })

  const session = Effect.fnUntraced(function* (id: ThreadId) {
    const revisions = yield* FiberHandle.make()
    const listeners = new Map<() => void, boolean>()
    const watchesDiff = () => listeners.values().some(Boolean)
    const inbox = yield* changes.subscribe(id)
    const clock = yield* Clock.Clock
    const budget = pace(clock, readInterval)
    const tick = pace(clock, refreshInterval)
    let view: CheckoutView = { changes: null, restack: null, diffRevision: null, cwd: null }

    let local = view

    yield* sync.audience.listen(() => inbox.wake('Resume'))

    const publish = (next: CheckoutView, diff: boolean) => {
      if (Equal.equals(diff ? local : view, next)) {
        return
      }

      if (diff) {
        local = next
      } else {
        view = next
      }

      for (const [listener, watchDiff] of listeners) {
        if (watchDiff === diff) {
          listener()
        }
      }
    }

    const publishSummary = (next: CheckoutView) => {
      publish(next, false)

      if (local.cwd !== next.cwd || local.changes === null) {
        publish(next, true)
      }
    }

    const read = Effect.fnUntraced(function* () {
      const checkout = sync.checkouts.find(id)
      const snapshot = checkout ? yield* readCheckoutSnapshot(checkout.cwd) : null

      const next = {
        changes: snapshot?.changes ?? null,
        cwd: checkout?.cwd ?? null,
        restack: yield* restack(id),
        diffRevision: null,
      }

      publishSummary(next)

      if (
        !checkout ||
        !snapshot ||
        !watchesDiff() ||
        shownPullRequests(checkout, sync.store).length !== 0
      ) {
        publish(next, true)

        return yield* FiberHandle.clear(revisions)
      }

      const revision = checkoutDiffRevision(checkout.cwd, comparisonOf(checkout, sync), snapshot)

      yield* FiberHandle.run(
        revisions,
        revision.pipe(
          Effect.map((diffRevision) =>
            publish({ ...next, restack: view.restack, diffRevision }, true),
          ),
        ),
      )
    })

    const update = Effect.fnUntraced(function* (touched: boolean) {
      if (touched) {
        budget.mark()

        tick.mark()

        return yield* read()
      }

      const value = yield* restack(id)

      publish({ ...view, restack: value }, false)

      publish({ ...local, restack: value }, true)
    })

    const next = Effect.suspend(() => {
      const due = tick.remaining()

      return inbox
        .takeAfter(() => budget.remaining())
        .pipe(Effect.timeoutOption(Duration.nanos(due > 0n ? due : 0n)))
    })

    yield* Effect.gen(function* () {
      yield* inbox.take

      yield* update(true)

      while (true) {
        const pending = Option.getOrUndefined(yield* next)

        const touched =
          pending === undefined ||
          pending.has('Durable') ||
          pending.has('Interactive') ||
          pending.has('Branch')

        if (touched || pending.has('Resume')) {
          yield* update(touched)
        }
      }
    }).pipe(Effect.forkScoped)

    return {
      view: (watchDiff: boolean) => (watchDiff ? local : view),
      listen: (listener: () => void, watchDiff: boolean) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            if (listeners.size === 0 || (watchDiff && !watchesDiff())) {
              inbox.wake('Durable')
            }

            listeners.set(listener, watchDiff)
          }),
          () =>
            Effect.suspend(() => {
              listeners.delete(listener)

              if (watchDiff && !watchesDiff()) {
                local = view

                return FiberHandle.clear(revisions)
              }

              return Effect.void
            }),
        ),
    }
  })

  return RcMap.make({ lookup: session })
}
