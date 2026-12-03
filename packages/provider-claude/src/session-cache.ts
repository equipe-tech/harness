import type { ThreadId } from '@harness/contracts/ids'
import { Deferred, Duration, Effect } from 'effect'
import type { Clock, Scope } from 'effect'

import type { ClaudeProcess } from './claude-process.ts'
import type { ClaudeSession } from './session-plan.ts'
import type { ToolExchange } from './tool-exchange.ts'

export type Parked = {
  readonly process: ClaudeProcess
  readonly state: ClaudeSession
  readonly held: ToolExchange | undefined
}

type Entry = Parked & { readonly taken: Deferred.Deferred<void> }

const maxParked = 4
const idleTimeout = Duration.hours(1)

export const makeSessionCache = (owner: Scope.Scope, clock: Clock.Clock) => {
  const parked = new Map<ThreadId, Entry>()
  const retiring = new Map<ThreadId, Deferred.Deferred<void>>()

  const remove = (id: ThreadId) => {
    const entry = parked.get(id)

    if (entry) {
      parked.delete(id)

      Deferred.doneUnsafe(entry.taken, Effect.void)
    }

    return entry
  }

  const retire = Effect.fnUntraced(function* (id: ThreadId, entry: Entry) {
    if (parked.get(id) !== entry) {
      return
    }

    const closed = Deferred.makeUnsafe<void>()

    retiring.set(id, closed)

    remove(id)

    yield* entry.process.retire.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          retiring.delete(id)

          Deferred.doneUnsafe(closed, Effect.void)
        }),
      ),
    )
  }, Effect.uninterruptible)

  const park = Effect.fnUntraced(function* (id: ThreadId, session: Parked) {
    const entry = { ...session, taken: Deferred.makeUnsafe<void>() }

    parked.set(id, entry)

    if (parked.size > maxParked) {
      const oldest = parked.entries().next()

      if (!oldest.done) {
        yield* retire(...oldest.value)
      }
    }

    yield* Effect.raceFirst(
      clock.sleep(idleTimeout).pipe(Effect.as(true)),
      Deferred.await(entry.taken).pipe(Effect.as(false)),
    ).pipe(
      Effect.flatMap((expired) => (expired ? retire(id, entry) : Effect.void)),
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

  return { park, take }
}
