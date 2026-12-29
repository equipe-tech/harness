import { Effect } from 'effect'

type ServiceState = { readonly pid: number; readonly startup: string }

export const foregroundQuit = <E, R>(service: Effect.Effect<ServiceState, E, R>) =>
  Effect.gen(function* () {
    const received = new Set<NodeJS.Signals>()
    let managed = true

    const receive = (signal: NodeJS.Signals) => {
      received.add(signal)
    }

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.prependListener('SIGINT', receive)

        process.prependListener('SIGTERM', receive)
      }),
      () =>
        Effect.sync(() => {
          process.off('SIGINT', receive)

          process.off('SIGTERM', receive)
        }),
    )

    yield* service.pipe(
      Effect.tap(({ pid, startup }) =>
        Effect.sync(() => {
          managed = startup === 'Unknown' || pid === process.pid
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    )

    return () => received.has('SIGINT') || (received.has('SIGTERM') && !managed)
  })
