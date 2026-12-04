import { Context, Effect, Layer, RcMap, Semaphore } from 'effect'

export class FileMutationLocks extends Context.Service<
  FileMutationLocks,
  {
    readonly withPaths: <A, E>(
      paths: ReadonlyArray<string>,
      work: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E>
  }
>()('@harness/tools/FileMutationLocks') {
  static readonly layer = Layer.effect(
    FileMutationLocks,
    Effect.gen(function* () {
      const gates = yield* RcMap.make({ lookup: (_path: string) => Semaphore.make(1) })

      return FileMutationLocks.of({
        withPaths: (paths, work) =>
          Effect.scoped(
            Effect.forEach([...new Set(paths)].sort(), (path) => RcMap.get(gates, path)).pipe(
              Effect.flatMap((held) =>
                held.reduceRight((next, gate) => gate.withPermit(next), work),
              ),
            ),
          ),
      })
    }),
  )
}
