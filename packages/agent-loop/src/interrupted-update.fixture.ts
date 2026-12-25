import { BunRuntime } from '@effect/platform-bun'
import { Config, Console, Deferred, Effect, Fiber } from 'effect'

import type { WorkerInbound } from './database-protocol.ts'
import { openEventDatabase } from './event-schema.ts'
import { threadDatabaseWorkers } from './thread-database.ts'

const endless =
  'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(*) FROM n'

const busy = Deferred.makeUnsafe<void>()

class BusyWorker extends Worker {
  constructor(url: URL) {
    super(url)

    this.addEventListener('message', (event: MessageEvent<{ readonly id?: number }>) => {
      if (event.data.id === -1) {
        Deferred.doneUnsafe(busy, Effect.void)
      }
    })
  }

  override postMessage(message: WorkerInbound) {
    if (message._tag === 'Query' && message.text.includes('thread_events_requests ON')) {
      super.postMessage({ ...message, id: -1, text: 'SELECT 1' })

      super.postMessage({ ...message, text: endless })
    } else {
      super.postMessage(message)
    }
  }
}

const interruptUpdate = Effect.gen(function* () {
  const filename = yield* Config.String('HARNESS_DATABASE')

  const update = yield* openEventDatabase(filename).pipe(
    Effect.provide(
      threadDatabaseWorkers(filename, (url, readonly) =>
        readonly ? new Worker(url) : new BusyWorker(url),
      ),
    ),
    Effect.scoped,
    Effect.forkChild,
  )

  yield* Deferred.await(busy)

  yield* Fiber.interrupt(update)

  yield* Console.log('interrupted')
})

BunRuntime.runMain(interruptUpdate)
