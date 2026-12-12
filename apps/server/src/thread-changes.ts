import type { ThreadId } from '@harness/contracts/ids'
import { Clock, Duration, Effect, Queue, Stream } from 'effect'
import type { Scope } from 'effect'

type Change = 'Durable' | 'Text'

const makeInbox = Effect.map(Queue.sliding<void>(1), (queue) => {
  const pending = new Set<Change>()

  return {
    wake: (change: Change) => {
      pending.add(change)

      Queue.offerUnsafe(queue, undefined)
    },
    take: Queue.take(queue).pipe(
      Effect.map(() => {
        const changes = new Set(pending)

        pending.clear()

        return changes
      }),
    ),
  }
})

type Inbox = Effect.Success<typeof makeInbox>

export const pace = (clock: Clock.Clock, interval: bigint) => {
  let due = 0n

  return {
    wait: Effect.suspend(() => {
      const remaining = due - clock.monotonicTimeNanosUnsafe()

      return remaining > 0n ? Effect.sleep(Duration.nanos(remaining)) : Effect.void
    }),
    mark: () => {
      due = clock.monotonicTimeNanosUnsafe() + interval
    },
  }
}

export const watchChanges = <A, E, R>(
  subscription: Effect.Effect<Inbox, never, Scope.Scope>,
  tick: Duration.Input,
  makeStep: (take: Inbox['take'], clock: Clock.Clock) => Effect.Effect<A | undefined, E, R>,
): Stream.Stream<A, E, R> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const inbox = yield* subscription
      const clock = yield* Clock.Clock

      yield* Effect.sleep(tick).pipe(
        Effect.andThen(Effect.sync(() => inbox.wake('Durable'))),
        Effect.forever,
        Effect.forkScoped({ startImmediately: true }),
      )

      return Stream.fromEffectRepeat(makeStep(inbox.take, clock)).pipe(
        Stream.filter((value) => value !== undefined),
      )
    }),
  )

export const makeThreadChanges = (initialArchiveRevision = 0) => {
  const watchers = new Map<ThreadId, Set<Inbox>>()
  const workspaceWatchers = new Set<Inbox>()
  let archiveRevision = initialArchiveRevision

  const publish = (id: ThreadId, change: Change) => {
    for (const inbox of watchers.get(id) ?? []) {
      inbox.wake(change)
    }

    if (change === 'Durable') {
      for (const inbox of workspaceWatchers) {
        inbox.wake(change)
      }
    }
  }

  return {
    publish,
    archiveRevision: () => archiveRevision,
    publishArchive: (id: ThreadId) => {
      archiveRevision++

      publish(id, 'Durable')

      return archiveRevision
    },
    publishWorkspace: () => {
      for (const inbox of workspaceWatchers) {
        inbox.wake('Durable')
      }
    },
    subscribeWorkspace: () =>
      Effect.acquireRelease(
        Effect.tap(makeInbox, (inbox) => Effect.sync(() => workspaceWatchers.add(inbox))),
        (inbox) => Effect.sync(() => workspaceWatchers.delete(inbox)),
      ),
    subscribe: (id: ThreadId) =>
      Effect.acquireRelease(
        Effect.map(makeInbox, (inbox) => {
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
