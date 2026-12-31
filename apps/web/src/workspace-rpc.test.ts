import { expect, test } from 'bun:test'

import { Effect } from 'effect'
import { RpcClient } from 'effect/rpc'
import type { RpcMessage } from 'effect/rpc'

import { requestProtocol } from './workspace-rpc.test-utils.ts'

test('the first workspace reply reaches a receiver registered before the write runs', async () => {
  const received: Array<RpcMessage.FromServerEncoded> = []

  const layer = requestProtocol(({ id }, write) =>
    write({ _tag: 'Chunk', requestId: id, values: [{ preview: false, threads: [] }] }),
  )

  await Effect.gen(function* () {
    const protocol = yield* RpcClient.Protocol

    const reply = protocol.send(1, {
      _tag: 'Request',
      id: 2,
      tag: 'WatchWorkspace',
      headers: [],
      payload: undefined,
    })

    yield* Effect.forkScoped(
      protocol.run(1, (frame) =>
        Effect.sync(() => {
          received.push(frame)
        }),
      ),
      { startImmediately: true },
    )

    yield* reply
  }).pipe(Effect.provide(layer), Effect.scoped, Effect.runPromise)

  expect(received).toEqual([
    { _tag: 'Chunk', requestId: 2, values: [{ preview: false, threads: [] }] },
  ])
})
