import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadFrame, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Fiber, Layer, Redacted, Stream } from 'effect'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import { TestClock } from 'effect/testing'

import {
  applyThreadFrame,
  ThreadWatch,
  WorkspaceWatch,
  workspaceWatches,
} from './WorkspaceClient.ts'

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

test('the authenticated watch opts into read metadata and keeps the timeline across status changes', async () => {
  const done: ThreadDetail = {
    ...thread,
    status: 'Done',
    timeline: [{ _tag: 'Message', sequence: 1, role: 'Assistant', text: 'Saved', sentAt: null }],
  }

  const protocol = Layer.effect(
    RpcClient.Protocol,
    RpcClient.Protocol.make((write) =>
      Effect.succeed({
        codecFor: RpcSerialization.json.codecFor,
        supportsAck: false,
        supportsTransferables: false,
        send: (clientId, request) => {
          if (request._tag !== 'Request' || request.tag !== 'WatchThread') {
            return Effect.void
          }

          const headers = Object.fromEntries(request.headers)

          expect(headers.authorization).toBe('Bearer fixture')
          expect(headers['x-harness-thread-metadata']).toBe('1')

          return write(clientId, {
            _tag: 'Chunk',
            requestId: request.id,
            values: [
              { _tag: 'Detail', thread: done },
              { _tag: 'Metadata', id: thread.id, sequence: 1, status: 'Idle' },
              { _tag: 'Metadata', id: thread.id, sequence: 1, status: 'Done' },
            ],
          })
        },
      }),
    ),
  )

  const received = await ThreadWatch.use((watch) =>
    watch(thread.id).pipe(Stream.take(3), Stream.runCollect),
  ).pipe(
    Effect.provide(
      workspaceWatches(protocol, { token: () => Redacted.make('fixture'), lock: () => undefined }),
    ),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(received).toEqual([done, { ...done, status: 'Idle' }, done])
  expect(received[1]?.timeline).toBe(received[0]?.timeline)
})

test('metadata cannot replace a different thread, newer detail or active run', () => {
  const frame: ThreadFrame = { _tag: 'Metadata', id: thread.id, sequence: 1, status: 'Idle' }
  const other: ThreadDetail = { ...thread, id: ThreadId.make('other'), status: 'Done' }
  const newer: ThreadDetail = { ...thread, sequence: 2, status: 'Done' }

  expect(applyThreadFrame(undefined, frame)).toBeUndefined()
  expect(applyThreadFrame(other, frame)).toBe(other)
  expect(applyThreadFrame(newer, frame)).toBe(newer)
  expect(applyThreadFrame(thread, frame)).toBe(thread)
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
