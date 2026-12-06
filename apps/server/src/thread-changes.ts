import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Queue } from 'effect'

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

export const makeThreadChanges = () => {
  const watchers = new Map<ThreadId, Set<Inbox>>()

  return {
    publish: (id: ThreadId, change: Change) => {
      for (const inbox of watchers.get(id) ?? []) {
        inbox.wake(change)
      }
    },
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
