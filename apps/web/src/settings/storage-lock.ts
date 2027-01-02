import { Effect } from 'effect'

export const withStorageLock =
  (key: string) =>
  <A, E>(write: Effect.Effect<A, E>): Effect.Effect<A, E | 'Unsaved'> =>
    typeof navigator === 'undefined' || !navigator.locks
      ? write
      : Effect.tryPromise({
          try: (signal) =>
            navigator.locks.request(key, { signal }, () =>
              Effect.runPromiseExit(write, { signal }),
            ),
          catch: () => 'Unsaved' as const,
        }).pipe(Effect.flatten)
