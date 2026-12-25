import { BunFileSystem } from '@effect/platform-bun'
import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Option, RcRef, Schedule, Semaphore } from 'effect'

import { readCheckout } from './git-checkout.ts'
import { watchMeters } from './idle-thread-meters.ts'
import type { QuotaCheck } from './idle-thread-meters.ts'
import type { MeterSources } from './workspace-meters.ts'

export type IdleThreadView = {
  readonly id: ThreadId
  readonly quotaCheck?: QuotaCheck | undefined
  readonly cwd: string | undefined
  readonly branch: string | null
  readonly live: boolean | null
  readonly checkRun: boolean
  readonly ahead: () => boolean
}

type Watch = {
  readonly view: () => IdleThreadView | undefined
  readonly wake: () => void
}

const verifyCheckouts = (checkouts: ReadonlyMap<string, ReadonlyArray<Watch>>) =>
  Effect.forEach(
    checkouts,
    ([cwd, watches]) =>
      Effect.map(readCheckout(cwd), ({ branch }) => {
        for (const watch of watches) {
          if (watch.view()?.branch !== branch) {
            watch.wake()
          }
        }
      }),
    { concurrency: 8, discard: true },
  )

const verifyViews = Effect.fnUntraced(function* (
  running: ReadonlySet<ThreadId>,
  subscribed: ReadonlySet<Watch>,
  meters: ReturnType<typeof watchMeters>,
) {
  const checkouts = new Map<string, Array<Watch>>()
  let due: Effect.Success<typeof meters> | undefined

  for (const watch of subscribed) {
    const view = watch.view()

    if (!view || view.ahead()) {
      watch.wake()

      continue
    }

    if (view.quotaCheck) {
      due ??= yield* meters

      if (due(view.quotaCheck)) {
        watch.wake()

        continue
      }
    }

    if (view.checkRun && view.live !== running.has(view.id)) {
      watch.wake()

      continue
    }

    if (view.cwd !== undefined) {
      checkouts.getOrInsertComputed(view.cwd, () => []).push(watch)
    }
  }

  yield* verifyCheckouts(checkouts)
})

export const makeIdleThreads = Effect.fnUntraced(function* (
  running: ReadonlySet<ThreadId>,
  trackVersions: Effect.Effect<Effect.Effect<boolean>>,
  sources: MeterSources,
) {
  const active = yield* RcRef.make({
    acquire: Effect.gen(function* () {
      const subscribed = new Set<Watch>()
      const meters = watchMeters(sources)
      let databaseChanged: Effect.Effect<boolean> = Effect.succeed(true)
      let baselineChanged = false

      const permit = yield* Semaphore.make(1)

      const refresh = Effect.sync(() => {
        for (const watch of subscribed) {
          watch.wake()
        }
      })

      yield* Effect.gen(function* () {
        databaseChanged = yield* trackVersions

        baselineChanged = subscribed.size > 0
      }).pipe(Effect.forkScoped({ startImmediately: true }))

      const inspect = Effect.gen(function* () {
        if (baselineChanged || (yield* databaseChanged)) {
          baselineChanged = false

          return yield* refresh
        }

        yield* verifyViews(running, subscribed, meters)
      })

      const tick = inspect.pipe(
        permit.withPermitsIfAvailable(1),
        Effect.flatMap((result) => (Option.isNone(result) ? refresh : Effect.void)),
        Effect.forkScoped({ startImmediately: true }),
      )

      yield* tick.pipe(
        Effect.schedule(Schedule.fixed('2 seconds')),
        Effect.provide(BunFileSystem.layer),
        Effect.forkScoped({ startImmediately: true }),
      )

      return subscribed
    }),
  })

  const subscribe = Effect.fnUntraced(function* (watch: Watch) {
    const subscribed = yield* RcRef.get(active)

    yield* Effect.acquireRelease(
      Effect.sync(() => subscribed.add(watch)),
      () => Effect.sync(() => subscribed.delete(watch)),
    )
  })

  return { subscribe }
})
