import type { ThreadId } from '@harness/contracts/ids'
import { Cause, Effect, Option, Queue } from 'effect'

const holdDuration = '5 minutes'

type Inbox<A> = Queue.Queue<A, Cause.Done>

export const makePausedRunHolds = <A>() => {
  const inboxes = new Map<ThreadId, Inbox<A>>()

  const next = (id: ThreadId, inbox: Inbox<A>) =>
    Effect.gen(function* () {
      const taken = yield* Queue.take(inbox).pipe(
        Effect.timeoutOption(holdDuration),
        Effect.catchIf(Cause.isDone, () => Effect.succeed(undefined)),
      )

      inboxes.delete(id)

      if (taken === undefined) {
        return Option.none<A>()
      }

      return Option.isSome(taken) ? taken : yield* Queue.poll(inbox)
    })

  const abandon = (id: ThreadId, inbox: Inbox<A>) =>
    Effect.suspend(() => {
      if (inboxes.get(id) !== inbox) {
        return Effect.succeed<Array<A>>([])
      }

      inboxes.delete(id)

      return Queue.clear(inbox)
    })

  return {
    inbox: (id: ThreadId) => inboxes.get(id),
    hold: (id: ThreadId, inbox: Inbox<A>) => {
      inboxes.set(id, inbox)
    },
    next,
    abandon,
  }
}
