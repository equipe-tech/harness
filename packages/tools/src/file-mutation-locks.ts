import { join } from 'node:path'

import { SqliteFileLock } from '@harness/sqlite-file-lock/sqlite-file-lock'
import { Context, Data, Effect, Layer, RcMap, Semaphore } from 'effect'
import type { Duration } from 'effect'

export class FileMutationLockError extends Data.TaggedError('FileMutationLockError')<{
  readonly reason: 'Timeout' | 'Failed'
}> {}

type Gate = <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<A, E | FileMutationLockError>

const stripeCount = 64

const stripeOf = (key: string) =>
  new Bun.CryptoHasher('sha256').update(key).digest().readUInt8(0) % stripeCount

const fileGate =
  (lock: typeof SqliteFileLock.Service): Gate =>
  (work) =>
    lock
      .exclusive(() => Effect.result(work))
      .pipe(
        Effect.mapError(({ reason }) => new FileMutationLockError({ reason })),
        Effect.flatMap(Effect.fromResult),
      )

const throughGates = <K, A, E>(
  gates: RcMap.RcMap<K, Gate>,
  keys: ReadonlyArray<K>,
  work: Effect.Effect<A, E>,
) =>
  Effect.scoped(
    Effect.forEach(keys, (key) => RcMap.get(gates, key)).pipe(
      Effect.flatMap((held) =>
        held.reduceRight<Effect.Effect<A, E | FileMutationLockError>>(
          (next, gate) => gate(next),
          work,
        ),
      ),
    ),
  )

export class FileMutationLocks extends Context.Service<
  FileMutationLocks,
  {
    readonly withPaths: <A, E>(
      paths: ReadonlyArray<string>,
      work: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | FileMutationLockError>
  }
>()('@harness/tools/FileMutationLocks') {
  static readonly layer = Layer.effect(
    FileMutationLocks,
    Effect.gen(function* () {
      const gates = yield* RcMap.make({
        lookup: (_path: string) =>
          Effect.map(
            Semaphore.make(1),
            (permits): Gate =>
              (work) =>
                permits.withPermit(work),
          ),
      })

      return FileMutationLocks.of({
        withPaths: (paths, work) => throughGates(gates, [...new Set(paths)].sort(), work),
      })
    }),
  )

  static readonly layerDirectory = (directory: string, wait: Duration.Input = '30 seconds') =>
    Layer.effect(
      FileMutationLocks,
      Effect.gen(function* () {
        const gates = yield* RcMap.make({
          lookup: (stripe: number) =>
            Layer.build(SqliteFileLock.layer(join(directory, `${stripe}.lock`), wait)).pipe(
              Effect.map((context) => fileGate(Context.get(context, SqliteFileLock))),
            ),
        })

        return FileMutationLocks.of({
          withPaths: (paths, work) =>
            throughGates(
              gates,
              [...new Set(paths.map(stripeOf))].sort((left, right) => left - right),
              work,
            ),
        })
      }),
    )
}
