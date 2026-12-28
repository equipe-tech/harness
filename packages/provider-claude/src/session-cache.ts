import { ProviderError } from '@harness/agent-loop/model-provider'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import {
  Data,
  Deferred,
  Duration,
  Effect,
  MutableHashMap,
  MutableHashSet,
  Option,
  Semaphore,
} from 'effect'
import type { Clock, Scope } from 'effect'

import type { ProcessLaunches } from './account-reminder.ts'
import type { ClaudeAccount } from './claude-accounts.ts'
import type { ClaudeProcess } from './claude-process.ts'
import type { ClaudeSession } from './session-plan.ts'
import type { ToolExchange } from './tool-exchange.ts'

export type Parked = {
  readonly process: ClaudeProcess
  readonly confirmation?: { readonly runId: RunId; readonly account: ClaudeAccount }
  readonly state: ClaudeSession
  readonly held: ToolExchange | undefined
}

class SessionKey extends Data.Class<{
  readonly directory: string
  readonly id: ThreadId
}> {}

type Entry = Parked & {
  readonly key: SessionKey
  readonly taken: Deferred.Deferred<void>
  readonly retire: (background?: boolean) => Effect.Effect<void>
}

const maxIdlePerDirectory = 4
const maxIdle = 8
const maxLaunchRecords = 128
const idleTimeout = Duration.hours(1)

const sessionState = () => ({
  parked: MutableHashMap.empty<SessionKey, Entry>(),
  retiring: MutableHashMap.empty<SessionKey, Deferred.Deferred<void>>(),
  billingFailures: MutableHashMap.empty<SessionKey, ProviderError>(),
  inFlight: MutableHashSet.empty<SessionKey>(),
  launches: new Map<string, ProcessLaunches>(),
})

export const makeClaudeSessionPool = (server?: Scope.Scope) => {
  const idle = new Set<Entry>()
  const closing = Semaphore.makeUnsafe(2)
  const shared = server && sessionState()

  return (owner: Scope.Scope, clock: Clock.Clock, directory: string) =>
    makeSessionCache({
      owner: server ?? owner,
      clock,
      idle,
      closing,
      directory,
      state: shared ?? sessionState(),
    })
}

type SessionCache = {
  readonly owner: Scope.Scope
  readonly clock: Clock.Clock
  readonly idle: Set<Entry>
  readonly closing: Semaphore.Semaphore
  readonly directory: string
  readonly state: ReturnType<typeof sessionState>
}

const makeSessionCache = ({ owner, clock, idle, closing, directory, state }: SessionCache) => {
  const key = (id: ThreadId) => new SessionKey({ directory, id })

  const acquire = (id: ThreadId) =>
    Effect.acquireRelease(
      Effect.suspend(() => {
        const session = key(id)

        if (MutableHashSet.has(state.inFlight, session)) {
          return Effect.fail(
            new ProviderError({
              reason: 'ThreadBusy',
              message: 'A provider response is already streaming for this thread.',
            }),
          )
        }

        MutableHashSet.add(state.inFlight, session)

        return Effect.succeed(session)
      }),
      (session) => Effect.sync(() => MutableHashSet.remove(state.inFlight, session)),
    )

  const recordBilling = (id: ThreadId, error: ProviderError) => {
    MutableHashMap.set(state.billingFailures, key(id), error)
  }

  const checkBilling = (id: ThreadId) =>
    Effect.suspend(() => {
      const session = key(id)
      const error = MutableHashMap.get(state.billingFailures, session)

      if (Option.isNone(error)) {
        return Effect.void
      }

      MutableHashMap.remove(state.billingFailures, session)

      return Effect.fail(error.value)
    })

  const launchKey = (id: ThreadId) => JSON.stringify([directory, id])

  const launches = (id: ThreadId, cacheThread = id) =>
    state.launches.get(launchKey(id)) ?? state.launches.get(launchKey(cacheThread))

  const recordLaunch = (id: ThreadId, record: ProcessLaunches | undefined) => {
    const session = launchKey(id)

    state.launches.delete(session)

    if (record) {
      state.launches.set(session, record)
    }

    const oldest = state.launches.keys().next().value

    if (state.launches.size > maxLaunchRecords && oldest !== undefined) {
      state.launches.delete(oldest)
    }
  }

  const parked = (session: SessionKey) =>
    Option.getOrUndefined(MutableHashMap.get(state.parked, session))

  const remove = (session: SessionKey) => {
    const entry = parked(session)

    if (entry) {
      MutableHashMap.remove(state.parked, session)

      idle.delete(entry)

      Deferred.doneUnsafe(entry.taken, Effect.void)
    }

    return entry
  }

  const retire = Effect.fnUntraced(function* (entry: Entry, background = false) {
    if (parked(entry.key) !== entry) {
      return
    }

    const closed = Deferred.makeUnsafe<void>()

    MutableHashMap.set(state.retiring, entry.key, closed)

    remove(entry.key)

    const close = entry.process.retire.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          MutableHashMap.remove(state.retiring, entry.key)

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
      key: key(id),
      taken: Deferred.makeUnsafe<void>(),
      retire: (background) => retire(entry, background),
    }

    MutableHashMap.set(state.parked, entry.key, entry)

    if (session.held === undefined) {
      idle.add(entry)

      const local = [...idle].filter((item) => item.key.directory === directory)

      if (local.length > maxIdlePerDirectory) {
        yield* local[0]?.retire() ?? Effect.void
      }

      if (idle.size > maxIdle) {
        yield* idle.values().next().value?.retire(true) ?? Effect.void
      }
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
    const session = key(id)
    const closed = MutableHashMap.get(state.retiring, session)

    if (Option.isSome(closed)) {
      yield* Deferred.await(closed.value)
    }

    return remove(session)
  })

  const discardToolExchange = (id: ThreadId) =>
    Effect.suspend(() => {
      const entry = parked(key(id))

      return entry?.held ? entry.retire() : Effect.void
    })

  return {
    owner,
    acquire,
    checkBilling,
    recordBilling,
    launches,
    recordLaunch,
    park,
    take,
    discardToolExchange,
  }
}
