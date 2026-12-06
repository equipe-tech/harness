import { BunFileSystem } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { threadRunIsLive } from './thread-runtime.ts'

const [filename, threadId] = Bun.argv.slice(2)

if (filename === undefined || threadId === undefined) {
  throw new Error('Expected a database path and thread ID')
}

await Effect.runPromise(
  Effect.gen(function* () {
    const status = threadRunIsLive(filename, ThreadId.make(threadId))

    yield* status

    yield* Effect.promise(() => Bun.write(Bun.stdout, 'ready\n'))

    yield* Effect.forEach(Array.from({ length: 512 }), () => status, { discard: true })
  }).pipe(Effect.provide(BunFileSystem.layer)),
)
