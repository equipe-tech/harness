import { Effect } from 'effect'

export const withStorageLock =
  (key: string) =>
  (write: Effect.Effect<void, 'Unsaved'>): Effect.Effect<void, 'Unsaved'> =>
    typeof navigator === 'undefined' || !navigator.locks
      ? write
      : Effect.tryPromise({
          try: (signal) =>
            navigator.locks.request(key, { signal }, () =>
              Effect.runPromiseExit(write, { signal }),
            ),
          catch: () => 'Unsaved' as const,
        }).pipe(Effect.flatten)
