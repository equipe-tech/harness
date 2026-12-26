import { Effect } from 'effect'
import type { KeyValueStore } from 'effect/persistence'

export const withStorageLock =
  (key: string) =>
  <E>(write: Effect.Effect<void, E>): Effect.Effect<void, E | 'Unsaved'> =>
    typeof navigator === 'undefined' || !navigator.locks
      ? write
      : Effect.tryPromise({
          try: (signal) =>
            navigator.locks.request(key, { signal }, () =>
              Effect.runPromiseExit(write, { signal }),
            ),
          catch: () => 'Unsaved' as const,
        }).pipe(Effect.flatten)

export const withCompanionRecord = <A, E, E2>(
  store: KeyValueStore.KeyValueStore,
  key: string,
  prepare: Effect.Effect<A, E>,
  commit: (prepared: A) => Effect.Effect<void, E2>,
) =>
  Effect.gen(function* () {
    const previous = yield* store.get(key)
    const rollback = previous === undefined ? store.remove(key) : store.set(key, previous)

    yield* prepare.pipe(
      Effect.flatMap(commit),
      Effect.onError(() => rollback.pipe(Effect.ignore)),
    )
  })
