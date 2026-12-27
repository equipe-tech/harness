import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'

import { threadProject } from './scenario.test-utils.ts'
import { terminalThread } from './terminal-thread.ts'

const refused = (thread: ThreadId) => Effect.flip(terminalThread(thread))

test('opens a terminal only in a saved coordinator that is not archived', () =>
  Effect.gen(function* () {
    const { database, cwd, id } = yield* threadProject
    const worker = ThreadId.make('worker')

    yield* Effect.gen(function* () {
      const catalog = yield* ThreadCatalog

      yield* catalog.prepareWorker(worker, id)

      expect((yield* terminalThread(id)).cwd).toBe(cwd)

      expect(yield* refused(worker)).toMatchObject({ reason: 'WorkerThread' })

      expect(yield* refused(ThreadId.make('absent'))).toMatchObject({ reason: 'NotFound' })

      yield* catalog.archives.archive(id, 1, null)

      expect(yield* refused(id)).toMatchObject({ reason: 'Archived' })
    }).pipe(Effect.provide(threadCatalogLayer(database)))
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))
