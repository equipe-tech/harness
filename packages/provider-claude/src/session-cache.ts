import type { ThreadId } from '@harness/contracts/ids'
import { Deferred, Duration, Effect, Semaphore } from 'effect'
import type { Clock, Scope } from 'effect'

import type { ClaudeProcess } from './claude-process.ts'
import type { ClaudeSession } from './session-plan.ts'
import type { ToolExchange } from './tool-exchange.ts'

export type Parked = {
  readonly process: ClaudeProcess
  readonly state: ClaudeSession
  readonly held: ToolExchange | undefined
}

type Entry = Parked & {
  readonly taken: Deferred.Deferred<void>
  readonly retire: (background?: boolean) => Effect.Effect<void>
}

const maxIdlePerDirectory = 4
const maxIdle = 8
const idleTimeout = Duration.hours(1)

export const makeClaudeSessionPool = () => {
  const idle = new Set<Entry>()
  const closing = Semaphore.makeUnsafe(2)

  return (owner: Scope.Scope, clock: Clock.Clock) => makeSessionCache(owner, clock, idle, closing)
}

const makeSessionCache = (
  owner: Scope.Scope,
  clock: Clock.Clock,
  idle: Set<Entry>,
  closing: Semaphore.Semaphore,
) => {
  const ready = new Map<ThreadId, Entry>()
  const exchanges = new Map<ThreadId, Entry>()
  const retiring = new Map<ThreadId, Deferred.Deferred<void>>()

  const parked = (id: ThreadId) => ready.get(id) ?? exchanges.get(id)

  const remove = (id: ThreadId) => {
    const entry = parked(id)

    if (entry) {
      ready.delete(id)

      exchanges.delete(id)

      idle.delete(entry)

      Deferred.doneUnsafe(entry.taken, Effect.void)
    }

    return entry
  }

  const retire = Effect.fnUntraced(function* (id: ThreadId, entry: Entry, background = false) {
    if (parked(id) !== entry) {
      return
    }

    const closed = Deferred.makeUnsafe<void>()

    retiring.set(id, closed)

    remove(id)

    const close = entry.process.retire.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          retiring.delete(id)

          Deferred.doneUnsafe(closed, Effect.void)
        }),
      ),
    )

    if (background && (yield* closing.takeIfAvailable(1))) {
      yield* close.pipe(
        Effect.ensuring(closing.release(1)),
        Effect.uninterruptible,
        Effect.forkIn(owner, { startImmediately: true }),
      )
    } else {
      yield* close
    }
  }, Effect.uninterruptible)

  const park = Effect.fnUntraced(function* (id: ThreadId, session: Parked) {
    const entry: Entry = {
      ...session,
      taken: Deferred.makeUnsafe<void>(),
      retire: (background) => retire(id, entry, background),
    }

    if (session.held === undefined) {
      ready.set(id, entry)

      idle.add(entry)

      if (ready.size > maxIdlePerDirectory) {
        yield* ready.values().next().value?.retire() ?? Effect.void
      }

      if (idle.size > maxIdle) {
        yield* idle.values().next().value?.retire(true) ?? Effect.void
      }
    } else {
      exchanges.set(id, entry)
    }

    yield* Effect.raceFirst(
      clock.sleep(idleTimeout).pipe(Effect.as(true)),
      Deferred.await(entry.taken).pipe(Effect.as(false)),
    ).pipe(
      Effect.flatMap((expired) => (expired ? entry.retire() : Effect.void)),
      Effect.ensuring(Effect.sync(() => idle.delete(entry))),
      Effect.forkIn(owner, { startImmediately: true }),
    )
  })

  const take = Effect.fnUntraced(function* (id: ThreadId) {
    const closed = retiring.get(id)

    if (closed) {
      yield* Deferred.await(closed)
    }

    return remove(id)
  })

  const discardToolExchange = (id: ThreadId) =>
    Effect.suspend(() => exchanges.get(id)?.retire() ?? Effect.void)

  return { park, take, discardToolExchange }
}
