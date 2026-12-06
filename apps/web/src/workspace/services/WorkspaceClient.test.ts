import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadFrame, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Fiber, Layer, Stream } from 'effect'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import { TestClock } from 'effect/testing'

import { applyThreadFrame, WorkspaceWatch, workspaceWatches } from './WorkspaceClient.ts'

const row: ThreadSummary = {
  id: ThreadId.make('frame-thread'),
  project: '/work',
  projectName: 'work',
  title: 'Thread',
  provider: 'Codex',
  status: 'Running',
  lastActivityAt: null,
}

const thread: ThreadDetail = {
  ...row,
  sequence: 1,
  runStartedAt: null,
  timeline: [],
  model: 'fixture',
  thinking: 'low',
  speed: 'standard',
}

test('a streaming frame replaces the text after its UTF-16 offset without duplicating a replay', () => {
  const held = applyThreadFrame(undefined, {
    _tag: 'Detail',
    thread: { ...thread, streaming: '🌱 old' },
  })

  const frame: ThreadFrame = { _tag: 'Streaming', from: 2, text: ' new' }
  const updated = applyThreadFrame(held, frame)

  expect(updated).toEqual({ ...thread, streaming: '🌱 new' })
  expect(applyThreadFrame(updated, frame)).toEqual({ ...thread, streaming: '🌱 new' })
})

test('a detail replaces the entire previous thread and a streaming frame can clear the text', () => {
  const held = { ...thread, streaming: 'old' }
  const replacement = { ...thread, sequence: 2 }

  expect(applyThreadFrame(held, { _tag: 'Detail', thread: replacement })).toEqual(replacement)
  expect(applyThreadFrame(held, { _tag: 'Streaming', from: 0, text: '' })).toEqual(thread)
})

test('emits the replacement workspace after the watch reconnects', async () => {
  const initial = { threads: [row], preview: false }

  const replacement = {
    threads: [{ ...row, id: ThreadId.make('after-reconnect'), title: 'After reconnect' }],
    preview: false,
  }

  const received = await Effect.gen(function* () {
    const disconnect = yield* Deferred.make<void>()
    let connected = false

    const protocol = Layer.effect(
      RpcClient.Protocol,
      RpcClient.Protocol.make((write) => {
        const first = !connected

        connected = true

        return Effect.succeed({
          codecFor: RpcSerialization.json.codecFor,
          supportsAck: false,
          supportsTransferables: false,
          send: (clientId, request) =>
            Effect.gen(function* () {
              if (request._tag !== 'Request' || request.tag !== 'WatchWorkspace') {
                return
              }

              yield* write(clientId, {
                _tag: 'Chunk',
                requestId: request.id,
                values: [first ? initial : replacement],
              })

              if (first) {
                yield* Deferred.await(disconnect)

                yield* write(clientId, {
                  _tag: 'Exit',
                  requestId: request.id,
                  exit: {
                    _tag: 'Failure',
                    cause: [
                      { _tag: 'Fail', error: { _tag: 'WorkspaceError', reason: 'Unavailable' } },
                    ],
                  },
                })
              }
            }),
        })
      }),
    )

    return yield* Effect.gen(function* () {
      const watch = yield* WorkspaceWatch
      const pull = yield* Stream.toPull(watch)
      const first = yield* pull
      const next = yield* Effect.forkChild(pull, { startImmediately: true })

      yield* Deferred.succeed(disconnect, undefined)

      yield* TestClock.adjust('1 second')

      return [first, yield* Fiber.join(next)]
    }).pipe(
      Effect.provide(workspaceWatches(protocol, { token: () => undefined, lock: () => undefined })),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(received).toEqual([[initial], [replacement]])
})
