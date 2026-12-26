import type { ThreadId } from '@harness/contracts/ids'
import type { PullRequestTarget } from '@harness/contracts/pull-request'
import { Effect, Latch } from 'effect'
import type { Duration } from 'effect'

import { makeInbox } from './thread-changes.ts'

type Inbox = Effect.Success<typeof makeInbox>

export type Awaited = PullRequestTarget & { readonly thread: ThreadId }

export const makePullRequestAudience = Effect.gen(function* () {
  const latch = yield* Latch.make()
  const subscribers = new Set<Inbox>()
  const listeners = new Set<() => void>()
  const watched = new Map<ThreadId, number>()
  const awaited = new Set<Awaited>()
  let scanWanted = false

  const publish = () => {
    for (const inbox of subscribers) {
      inbox.wake('Interactive')
    }

    for (const listener of listeners) {
      listener()
    }
  }

  const wake = () => {
    latch.openUnsafe()
  }

  const requestScan = () => {
    scanWanted = true

    wake()
  }

  const enter = (inbox: Inbox, watching: ThreadId | undefined) => {
    subscribers.add(inbox)

    if (watching !== undefined) {
      watched.set(watching, (watched.get(watching) ?? 0) + 1)
    }

    requestScan()
  }

  const leave = (inbox: Inbox, watching: ThreadId | undefined) => {
    subscribers.delete(inbox)

    if (watching === undefined) {
      return
    }

    const remaining = (watched.get(watching) ?? 1) - 1

    if (remaining === 0) {
      watched.delete(watching)
    } else {
      watched.set(watching, remaining)
    }
  }

  return {
    publish,
    wake,
    requestScan,
    scanWanted: () => scanWanted,
    scanStarted: () => {
      scanWanted = false
    },
    rest: (duration: Duration.Input) => latch.await.pipe(Effect.timeoutOption(duration)),
    rouse: () => {
      latch.closeUnsafe()
    },
    connected: () => subscribers.size > 0,
    watched: (): ReadonlyMap<ThreadId, number> => watched,
    awaited: (): ReadonlySet<Awaited> => awaited,
    awaiting: (thread: ThreadId, { owner, name, number }: PullRequestTarget) => {
      const entry = { thread, owner, name, number }

      return Effect.acquireRelease(
        Effect.sync(() => {
          awaited.add(entry)

          publish()

          wake()
        }),
        () =>
          Effect.sync(() => {
            awaited.delete(entry)

            publish()
          }),
      )
    },
    subscribe: (watching?: ThreadId) =>
      Effect.acquireRelease(
        Effect.tap(makeInbox, (inbox) => Effect.sync(() => enter(inbox, watching))),
        (inbox) => Effect.sync(() => leave(inbox, watching)),
      ),
    listen: (listener: () => void) =>
      Effect.acquireRelease(
        Effect.sync(() => listeners.add(listener)),
        () => Effect.sync(() => listeners.delete(listener)),
      ),
  }
})

export type PullRequestAudience = Effect.Success<typeof makePullRequestAudience>
