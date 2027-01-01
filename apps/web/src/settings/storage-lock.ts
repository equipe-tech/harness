import { Effect } from 'effect'

export const withStorageLock =
  (key: string) =>
  <A, E>(operation: Effect.Effect<A, E>): Effect.Effect<A, E | 'Unsaved'> =>
    typeof navigator === 'undefined' || !navigator.locks
      ? operation
      : Effect.tryPromise({
          try: (signal) =>
            navigator.locks.request(key, { signal }, () =>
              Effect.runPromiseExit(operation, { signal }),
            ),
          catch: () => 'Unsaved' as const,
        }).pipe(Effect.flatten)
