import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError, WorkspaceRpc } from '@harness/contracts/workspace-rpc'
import type { ThreadAlertPreview, ThreadAlertPreviewKey } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import { RpcGroup } from 'effect/rpc'
import { Query } from 'effect/ui'

import { workspaceHttp } from '../workspace-rpc.test-utils.ts'
import { WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'
import { GetInboxPreviews } from './GetInboxPreviews.ts'

const previewRpc = RpcGroup.make(
  ...Array.from(WorkspaceRpc.requests.values()).filter(
    (rpc) => rpc._tag === 'GetThreadAlertPreviews',
  ),
)

const keys = Array.from({ length: 17 }, (_, index) => ({
  id: ThreadId.make(`thread-${index + 1}`),
  kind: 'Done' as const,
  sequence: 100 + index,
}))

const read = (
  reply: (
    keys: ReadonlyArray<ThreadAlertPreviewKey>,
  ) => Effect.Effect<ReadonlyArray<ThreadAlertPreview>, WorkspaceError>,
) =>
  GetInboxPreviews.get({ keys }).pipe(
    Effect.provide(
      Layer.merge(Query.layer(), GetInboxPreviews.layer).pipe(
        Layer.provide(WorkspaceClient.layer),
        Layer.provide(workspaceHttp(previewRpc)),
        Layer.provide(
          previewRpc.toLayer({ GetThreadAlertPreviews: (request) => reply(request.keys) }),
        ),
      ),
    ),
  )

const excerpts = (requested: ReadonlyArray<ThreadAlertPreviewKey>) =>
  requested.map((key) => ({ ...key, text: `Result of ${key.id}` }))

test('splits a queue of seventeen into two requests and returns the seventeenth excerpt', async () => {
  const requested: Array<ReadonlyArray<ThreadAlertPreviewKey>> = []

  const rows = await read((chunk) => {
    requested.push(chunk)

    return Effect.succeed(excerpts(chunk))
  }).pipe(Effect.runPromise)

  expect(requested.map(({ length }) => length).sort((a, b) => a - b)).toEqual([1, 16])
  expect(new Set(requested.flat().map(({ id }) => id)).size).toBe(17)

  expect(rows).toHaveLength(17)

  expect(rows).toContainEqual({
    id: ThreadId.make('thread-17'),
    kind: 'Done',
    sequence: 116,
    text: 'Result of thread-17',
  })
})

const failing = (reason: WorkspaceError['reason'], last: number) =>
  read((chunk) =>
    chunk.length === last
      ? Effect.fail(new WorkspaceError({ reason }))
      : Effect.succeed(excerpts(chunk)),
  )

test('keeps the excerpts that arrived when another request fails', async () => {
  const rows = await failing('Unavailable', 16).pipe(Effect.runPromise)

  expect(rows).toEqual([
    { id: ThreadId.make('thread-17'), kind: 'Done', sequence: 116, text: 'Result of thread-17' },
  ])
})

test('fails as a whole when the session is refused or nothing arrived', async () => {
  const refused = await failing('Unauthorized', 16).pipe(Effect.flip, Effect.runPromise)

  expect(refused.reason).toBe('Unauthorized')

  const nothing = await read(() => Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))).pipe(
    Effect.flip,
    Effect.runPromise,
  )

  expect(nothing.reason).toBe('Unavailable')
})
