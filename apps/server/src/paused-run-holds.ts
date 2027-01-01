import { activeRun } from '@harness/agent-loop/thread-projections'
import type { ThreadId } from '@harness/contracts/ids'
import { Cause, Effect, Exit, Option, Queue } from 'effect'

import {
  cancelledBy,
  isAnswered,
  reject,
  rejection,
  savedEvents,
  threadOf,
} from './thread-attempt.ts'
import type { Attempt } from './thread-attempt.ts'
import { unavailable } from './workspace-unavailable.ts'

const holdDuration = '5 minutes'

type Inbox = Queue.Queue<Attempt, Cause.Done>

export const makePausedRunHolds = (
  database: string,
  attempts: Map<ThreadId, Attempt>,
  ownershipChanged: (id: ThreadId) => void,
  finishReview: (id: ThreadId) => Effect.Effect<void>,
) => {
  const inboxes = new Map<ThreadId, Inbox>()

  const relinquish = Effect.fnUntraced(function* (current: Attempt) {
    const id = threadOf(current)

    if (attempts.get(id) === current) {
      yield* finishReview(id)

      if (attempts.get(id) === current) {
        attempts.delete(id)
      }
    }
  })

  const finish = Effect.fnUntraced(function* (current: Attempt, exit: Exit.Exit<unknown, unknown>) {
    yield* relinquish(current)

    if (Exit.isFailure(exit) && !(yield* isAnswered(current))) {
      yield* reject(current, rejection(exit.cause))
    }
  })

  const settle = (
    current: Attempt,
    exit: Exit.Exit<unknown, unknown>,
    inbox: Inbox | undefined,
    previouslyPaused: boolean,
  ) =>
    Effect.gen(function* () {
      const id = threadOf(current)

      if (Exit.isSuccess(exit)) {
        return false
      }

      const rejected = !(yield* isAnswered(current))

      const saved =
        inbox !== undefined && (!rejected || previouslyPaused)
          ? yield* savedEvents(database, id).pipe(Effect.orElseSucceed(() => []))
          : []

      const retain =
        inbox !== undefined && !cancelledBy(current, saved) && Option.isSome(activeRun(saved))

      if (retain) {
        inboxes.set(id, inbox)

        yield* relinquish(current)

        ownershipChanged(id)
      }

      if (rejected) {
        yield* reject(current, rejection(exit.cause))
      }

      return retain
    })

  const drop = (current: Attempt) =>
    Effect.suspend(() => {
      if (attempts.get(threadOf(current)) === current) {
        attempts.delete(threadOf(current))
      }

      return reject(current, unavailable())
    })

  const next = (id: ThreadId, inbox: Inbox) =>
    Effect.gen(function* () {
      const taken = yield* Queue.take(inbox).pipe(
        Effect.timeoutOption(holdDuration),
        Effect.catchIf(Cause.isDone, () => Effect.succeed(undefined)),
      )

      inboxes.delete(id)

      if (taken === undefined) {
        return Option.none<Attempt>()
      }

      return Option.isSome(taken) ? taken : yield* Queue.poll(inbox)
    })

  const abandon = (id: ThreadId, inbox: Inbox) =>
    Effect.suspend(() => {
      if (inboxes.get(id) !== inbox) {
        return Effect.void
      }

      inboxes.delete(id)

      return Effect.flatMap(Queue.clear(inbox), (stranded) =>
        Effect.forEach(stranded, drop, { discard: true }),
      )
    })

  const release = (id: ThreadId) =>
    Effect.suspend(() => {
      const inbox = inboxes.get(id)

      return inbox ? Effect.asVoid(Queue.end(inbox)) : Effect.void
    })

  return {
    inbox: (id: ThreadId) => inboxes.get(id),
    release,
    settle,
    finish,
    drop,
    next,
    abandon,
  }
}
