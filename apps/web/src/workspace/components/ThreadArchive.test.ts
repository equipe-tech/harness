import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceRpc } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import { RpcGroup } from 'effect/rpc'

import { workspaceHttp } from '../../workspace-rpc.test-utils.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { ArchiveThread } from './ThreadArchive.ts'

const olderServer = RpcGroup.make(
  ...Array.from(WorkspaceRpc.requests.values()).filter((rpc) => rpc._tag === 'ArchiveThread'),
)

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
