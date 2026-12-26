import type { ThreadId } from '@harness/contracts/ids'
import type { LinkedPullRequest } from '@harness/contracts/pull-request'
import { Clock, Duration, Effect, Equal, Option, RcMap } from 'effect'

import { readCheckoutChanges } from './checkout-changes.ts'
import type { CheckoutRead } from './checkout-changes.ts'
import { comparisonOf } from './checkout-diff-source.ts'
import { makeRestackReader } from './pull-request-restack.ts'
import { pullRequestKey } from './pull-request-store.ts'
import type { PullRequestSync } from './pull-request-sync.ts'
import { pace } from './thread-changes.ts'
import type { ThreadChanges } from './thread-changes.ts'
import { shownPullRequests } from './thread-pull-requests.ts'

type CheckoutView = {
  readonly changes: CheckoutRead | null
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

  const status = (id: ThreadId, watchDiff: boolean) => {
    const checkout = sync.checkouts.find(id)

    if (checkout === undefined) {
      return Effect.succeed(null)
    }

    const local = watchDiff && shownPullRequests(checkout, sync.store).length === 0

    return readCheckoutChanges(checkout.cwd, local ? comparisonOf(checkout, sync) : undefined)
  }

  const session = Effect.fnUntraced(function* (id: ThreadId) {
    const listeners = new Map<() => void, boolean>()
    const watchesDiff = () => listeners.values().some(Boolean)
    const inbox = yield* changes.subscribe(id)
    const clock = yield* Clock.Clock
    const budget = pace(clock, readInterval)
    const tick = pace(clock, refreshInterval)
    let view: CheckoutView = { changes: null, restack: null }

    yield* sync.audience.listen(() => inbox.wake('Resume'))

    const publish = (next: CheckoutView) => {
      if (Equal.equals(view, next)) {
        return
      }

      view = next

      for (const listener of listeners.keys()) {
        listener()
      }
    }

    const update = Effect.fnUntraced(function* (checkout: boolean) {
      if (checkout) {
        budget.mark()

        tick.mark()
      }

      publish({
        changes: checkout ? yield* status(id, watchesDiff()) : view.changes,
        restack: yield* restack(id),
      })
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
      view: () => view,
      listen: (listener: () => void, watchDiff: boolean) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            if (listeners.size === 0 || (watchDiff && !watchesDiff())) {
              inbox.wake('Durable')
            }

            listeners.set(listener, watchDiff)
          }),
          () => Effect.sync(() => listeners.delete(listener)),
        ),
    }
  })

  return RcMap.make({ lookup: session })
}
