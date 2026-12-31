import { ProviderError } from '@harness/agent-loop/model-provider'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import { Deferred, Duration, Effect, Semaphore } from 'effect'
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

type Entry = Parked & {
  readonly key: string
  readonly directory: string
  readonly taken: Deferred.Deferred<void>
  readonly retire: (background?: boolean) => Effect.Effect<void>
}

const maxIdlePerDirectory = 4
const maxIdle = 8
const maxLaunchRecords = 128
const idleTimeout = Duration.hours(1)

const sessionState = () => ({
  parked: new Map<string, Entry>(),
  retiring: new Map<string, Deferred.Deferred<void>>(),
  billingFailures: new Map<string, ProviderError>(),
  inFlight: new Set<string>(),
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
  const key = (id: ThreadId) => JSON.stringify([directory, id])

  const acquire = (id: ThreadId) =>
    Effect.acquireRelease(
      Effect.suspend(() => {
        const session = key(id)

        if (state.inFlight.has(session)) {
          return Effect.fail(
            new ProviderError({
              reason: 'ThreadBusy',
              message: 'A provider response is already streaming for this thread.',
            }),
          )
        }

        state.inFlight.add(session)

        return Effect.succeed(session)
      }),
      (session) => Effect.sync(() => state.inFlight.delete(session)),
    )

  const recordBilling = (id: ThreadId, error: ProviderError) => {
    state.billingFailures.set(key(id), error)
  }

  const checkBilling = (id: ThreadId) =>
    Effect.suspend(() => {
      const session = key(id)
      const error = state.billingFailures.get(session)

      if (!error) {
        return Effect.void
      }

      state.billingFailures.delete(session)

      return Effect.fail(error)
    })

  const launches = (id: ThreadId, cacheThread = id) =>
    state.launches.get(key(id)) ?? state.launches.get(key(cacheThread))

  const recordLaunch = (id: ThreadId, record: ProcessLaunches | undefined) => {
    const session = key(id)

    state.launches.delete(session)

    if (record) {
      state.launches.set(session, record)
    }

    const oldest = state.launches.keys().next().value

    if (state.launches.size > maxLaunchRecords && oldest !== undefined) {
      state.launches.delete(oldest)
    }
  }

  const remove = (session: string) => {
    const entry = state.parked.get(session)

    if (entry) {
      state.parked.delete(session)

      idle.delete(entry)

      Deferred.doneUnsafe(entry.taken, Effect.void)
    }

    return entry
  }

  const retire = Effect.fnUntraced(function* (entry: Entry, background = false) {
    if (state.parked.get(entry.key) !== entry) {
      return
    }

    const closed = Deferred.makeUnsafe<void>()

    state.retiring.set(entry.key, closed)

    remove(entry.key)

    const close = entry.process.retire.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          state.retiring.delete(entry.key)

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
      directory,
      taken: Deferred.makeUnsafe<void>(),
      retire: (background) => retire(entry, background),
    }

    state.parked.set(entry.key, entry)

    if (session.held === undefined) {
      idle.add(entry)

      const local = [...idle].filter((item) => item.directory === directory)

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
    const closed = state.retiring.get(session)

    if (closed) {
      yield* Deferred.await(closed)
    }

    return remove(session)
  })

  const discardToolExchange = (id: ThreadId) =>
    Effect.suspend(() => {
      const entry = state.parked.get(key(id))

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
