import { BunFileSystem } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { makeThreadLocks } from './thread-runtime.ts'

const filename = Bun.argv[2]

if (filename === undefined) {
  throw new Error('Expected a database path')
}

const { withThreadLock, trackThreadRun } = makeThreadLocks()

const own = <R>(id: string, run: Effect.Effect<void, unknown, R>) => {
  const thread = ThreadId.make(id)

  return withThreadLock(filename, thread, trackThreadRun(filename, thread, run))
}

await own(
  'first',
  own(
    'second',
    Effect.gen(function* () {
      yield* own('released', Effect.void)

      yield* Effect.promise(() => Bun.write(Bun.stdout, 'ready\n'))

      yield* Effect.promise(() => Bun.stdin.text())
    }),
  ),
).pipe(Effect.provide(BunFileSystem.layer), Effect.runPromise)
