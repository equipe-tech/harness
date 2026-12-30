import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Layer, Queue } from 'effect'

import { workspaceHttp, workspaceRequests } from '../../workspace-rpc.test-utils.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { ArchiveThread } from './ThreadArchive.ts'

const olderServer = workspaceRequests('ArchiveThread')

test('a server without conditional archive refuses a reviewed completion and archives nothing', async () => {
  const id = ThreadId.make('done')
  const archived: Array<string> = []

  const client = WorkspaceClient.layer.pipe(
    Layer.provide(workspaceHttp(olderServer)),
    Layer.provide(
      olderServer.toLayer({
        ArchiveThread: (request) =>
          Effect.sync(() => {
            archived.push(request.id)

            return { revision: 1, worktree: { _tag: 'None' as const } }
          }),
      }),
    ),
  )

  await Effect.gen(function* () {
    const refused = yield* Effect.flip(
      ArchiveThread.make({ id, completedRevision: 'reviewed' }).effect,
    )

    expect(refused).toMatchObject({ reason: 'ServerOutdated' })
    expect(archived).toEqual([])

    yield* ArchiveThread.make({ id }).effect

    expect(archived).toEqual(['done'])
  }).pipe(Effect.provide(ArchiveThread.layer.pipe(Layer.provide(client))), Effect.runPromise)
})

test('leaves browser connections free for other requests while a large batch is archived', async () => {
  const ids = Array.from({ length: 8 }, (_, index) => ThreadId.make(`thread-${index}`))

  await Effect.gen(function* () {
    const started = yield* Queue.unbounded<string>()
    const release = yield* Deferred.make<void>()

    const client = WorkspaceClient.layer.pipe(
      Layer.provide(workspaceHttp(olderServer)),
      Layer.provide(
        olderServer.toLayer({
          ArchiveThread: ({ id }) =>
            Queue.offer(started, id).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as({ revision: 1, worktree: { _tag: 'None' as const } }),
            ),
        }),
      ),
    )

    yield* Effect.gen(function* () {
      const batch = yield* Effect.forkChild(
        Effect.forEach(ids, (id) => ArchiveThread.make({ id }).effect, {
          concurrency: 'unbounded',
        }),
      )

      const first = yield* Queue.takeBetween(started, 3, ids.length)

      expect(first).toHaveLength(3)

      yield* Deferred.succeed(release, undefined)

      expect(yield* Fiber.join(batch)).toHaveLength(ids.length)
    }).pipe(Effect.provide(ArchiveThread.layer.pipe(Layer.provide(client))))
  }).pipe(Effect.runPromise)
})
