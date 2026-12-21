import { BunFileSystem } from '@effect/platform-bun'
import type { ThreadId } from '@harness/contracts/ids'
import { threadRunProbe } from '@harness/thread-runtime/thread-runtime'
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

const verifyRuns = Effect.fnUntraced(function* (
  filename: string,
  runs: ReadonlyMap<ThreadId, ReadonlyArray<Watch>>,
  running?: ReadonlySet<ThreadId>,
) {
  if (runs.size === 0) {
    return
  }

  const probe = yield* threadRunProbe(filename)

  const check = (watches: ReadonlyArray<Watch>, current: boolean | null) => {
    for (const watch of watches) {
      if (watch.view()?.live !== current) {
        watch.wake()
      }
    }
  }

  if (probe === undefined) {
    for (const [id, watches] of runs) {
      check(watches, running?.has(id) ?? false)
    }

    return
  }

  yield* Effect.forEach(
    runs,
    ([id, watches]) =>
      Effect.gen(function* () {
        const live = running?.has(id) || (yield* probe(id).pipe(Effect.orElseSucceed(() => null)))

        check(watches, live)
      }),
    { concurrency: 8, discard: true },
  )
})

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
  filename: string,
  subscribed: ReadonlySet<Watch>,
  meters: ReturnType<typeof watchMeters>,
  running?: ReadonlySet<ThreadId>,
) {
  const checkouts = new Map<string, Array<Watch>>()
  const runs = new Map<ThreadId, Array<Watch>>()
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

    if (view.checkRun) {
      runs.getOrInsertComputed(view.id, () => []).push(watch)
    }

    if (view.cwd !== undefined) {
      checkouts.getOrInsertComputed(view.cwd, () => []).push(watch)
    }
  }

  yield* Effect.all([verifyCheckouts(checkouts), verifyRuns(filename, runs, running)], {
    concurrency: 2,
    discard: true,
  })
})

export const makeIdleThreads = Effect.fnUntraced(function* (
  filename: string,
  trackVersions: Effect.Effect<Effect.Effect<boolean>>,
  sources: MeterSources,
  running?: ReadonlySet<ThreadId>,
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

        yield* verifyViews(filename, subscribed, meters, running)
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
