import type { ThreadId } from '@harness/contracts/ids'
import { Clock, Duration, Effect, Latch, Scope, Stream } from 'effect'

import { makeStartupProgress } from './startup-progress.ts'

type ThreadChange = 'Durable' | 'Text' | 'Read' | 'Interactive' | 'Branch' | 'RunEnded' | 'Released'

type Change = ThreadChange | 'Resume' | 'Recheck'

export type PendingChanges = ReadonlySet<Change>

type Delay = (pending: PendingChanges) => bigint

export const makeInbox = Effect.map(Latch.make(), (signal) => {
  let pending = new Set<Change>()

  const wait = (delay: Delay) =>
    Effect.gen(function* () {
      while (true) {
        const remaining = delay(pending)

        if (remaining <= 0n) {
          return
        }

        signal.closeUnsafe()

        yield* signal.await.pipe(Effect.timeoutOption(Duration.nanos(remaining)))
      }
    })

  const takeAfter = (delay: Delay) =>
    Effect.gen(function* () {
      if (pending.size === 0) {
        yield* signal.await
      }

      yield* wait(delay)

      const changes = pending

      pending = new Set()

      signal.closeUnsafe()

      return changes
    })

  return {
    interactive: Effect.gen(function* () {
      while (!pending.has('Interactive')) {
        signal.closeUnsafe()

        yield* signal.await
      }
    }),
    beginDetail: () => {
      if (pending.delete('Durable')) {
        pending.add('Recheck')
      }

      pending.delete('RunEnded')

      pending.delete('Released')
    },
    wake: (change: Change) => {
      if (pending.has(change)) {
        return
      }

      pending.add(change)

      if (change === 'RunEnded' || change === 'Released') {
        pending.add('Durable')
      }

      signal.openUnsafe()
    },
    wait,
    takeAfter,
    take: takeAfter(() => 0n),
  }
})

type Inbox = Effect.Success<typeof makeInbox>

export const pace = (clock: Clock.Clock, interval: bigint) => {
  let due = 0n

  return {
    deadline: () => due,
    remaining: () => due - clock.monotonicTimeNanosUnsafe(),
    mark: () => {
      due = clock.monotonicTimeNanosUnsafe() + interval
    },
  }
}

export const watchChanges = <A, E, R>(
  subscription: Effect.Effect<Inbox, never, Scope.Scope>,
  tick: Duration.Input | ((wake: () => void) => Effect.Effect<void, never, Scope.Scope>),
  makeStep: (inbox: Inbox, clock: Clock.Clock) => Effect.Effect<A | undefined, E, R>,
  shouldCheck: () => boolean = () => true,
): Stream.Stream<A, E, R> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const inbox = yield* subscription
      const clock = yield* Clock.Clock

      if (typeof tick === 'function') {
        yield* tick(() => inbox.wake('Durable'))
      } else {
        yield* Effect.sleep(tick).pipe(
          Effect.andThen(
            Effect.sync(() => {
              if (shouldCheck()) {
                inbox.wake('Durable')
              }
            }),
          ),
          Effect.forever,
          Effect.forkScoped({ startImmediately: true }),
        )
      }

      return Stream.fromEffectRepeat(makeStep(inbox, clock)).pipe(
        Stream.filter((value) => value !== undefined),
      )
    }),
  )

type SubscribeHistory = (
  id: ThreadId | undefined,
  notify: () => void,
) => Effect.Effect<unknown, never, Scope.Scope>

export const makeThreadChanges = (
  initialArchiveRevision = 0,
  subscribeHistory?: SubscribeHistory,
) => {
  const subscribedInbox = (ids: ReadonlyArray<ThreadId | undefined>) =>
    subscribeHistory
      ? Effect.tap(makeInbox, (inbox) =>
          Effect.forEach(ids, (id) => subscribeHistory(id, () => inbox.wake('Durable')), {
            discard: true,
          }),
        )
      : makeInbox

  const watchers = new Map<ThreadId, Set<Inbox>>()
  const workspaceWatchers = new Map<Inbox, (id: ThreadId, change: ThreadChange) => boolean>()
  let archiveRevision = initialArchiveRevision

  const wakeThread = (id: ThreadId, change: ThreadChange) => {
    for (const inbox of watchers.get(id) ?? []) {
      inbox.wake(change)
    }
  }

  const publish = (id: ThreadId, change: ThreadChange) => {
    wakeThread(id, change)

    if (change !== 'Text' && change !== 'Branch') {
      for (const [inbox, accepts] of workspaceWatchers) {
        if (accepts(id, change)) {
          inbox.wake(change)
        }
      }
    }
  }

  const publishWorkspace = (change: 'Interactive' | 'Resume' = 'Interactive') => {
    for (const inbox of workspaceWatchers.keys()) {
      inbox.wake(change)
    }
  }

  return {
    publish,
    startup: makeStartupProgress((id) => wakeThread(id, 'Interactive')),
    archiveRevision: () => archiveRevision,
    publishArchive: (id: ThreadId) => {
      archiveRevision++

      publish(id, 'Interactive')

      return archiveRevision
    },
    publishWorkspace,
    publishGroups: () => {
      publishWorkspace()

      for (const inboxes of watchers.values()) {
        for (const inbox of inboxes) {
          inbox.wake('Interactive')
        }
      }
    },
    subscribeWorkspace: (unread: (id: ThreadId) => boolean, ids?: ReadonlyArray<ThreadId>) =>
      Effect.acquireRelease(
        Effect.tap(subscribedInbox(ids ?? [undefined]), (inbox) =>
          Effect.sync(() =>
            workspaceWatchers.set(
              inbox,
              (id, change) => (!ids || ids.includes(id)) && (change !== 'Read' || unread(id)),
            ),
          ),
        ),
        (inbox) => Effect.sync(() => workspaceWatchers.delete(inbox)),
      ),
    subscribeThreads: Effect.gen(function* () {
      const inbox = yield* makeInbox
      const scope = yield* Effect.scope
      const followed = new Set<ThreadId>()

      yield* Effect.acquireRelease(
        Effect.sync(() =>
          workspaceWatchers.set(inbox, (id, change) => change !== 'Read' && followed.has(id)),
        ),
        () => Effect.sync(() => workspaceWatchers.delete(inbox)),
      )

      const follow = Effect.fnUntraced(function* (ids: ReadonlyArray<ThreadId>) {
        const added = ids.filter((id) => !followed.has(id))

        for (const id of added) {
          followed.add(id)

          yield* (subscribeHistory?.(id, () => inbox.wake('Durable')) ?? Effect.void).pipe(
            Effect.provideService(Scope.Scope, scope),
          )
        }

        if (added.length > 0) {
          inbox.wake('Durable')
        }
      })

      return { inbox, follow }
    }),
    subscribe: (id: ThreadId) =>
      Effect.acquireRelease(
        Effect.map(subscribedInbox([id]), (inbox) => {
          const subscribed = watchers.get(id) ?? new Set()

          watchers.set(id, subscribed.add(inbox))

          return inbox
        }),
        (inbox) =>
          Effect.sync(() => {
            const subscribed = watchers.get(id)

            if (subscribed?.delete(inbox) && subscribed.size === 0) {
              watchers.delete(id)
            }
          }),
      ),
  }
}

export type ThreadChanges = ReturnType<typeof makeThreadChanges>
