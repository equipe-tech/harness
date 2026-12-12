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

test('keeps equal messages by reference without hiding an edited reply', () => {
  const prompt = {
    _tag: 'Message',
    sequence: 1,
    role: 'User',
    text: 'Check',
    sentAt: null,
  } as const

  const reply = { ...prompt, sequence: 2, role: 'Assistant', text: 'Pending' } as const

  const updated = applyThreadFrame(
    { ...thread, timeline: [prompt, reply] },
    {
      _tag: 'Detail',
      thread: { ...thread, timeline: [{ ...prompt }, { ...reply, text: 'Done' }] },
    },
  )

  expect(updated?.timeline[0]).toBe(prompt)
  expect(updated?.timeline[1]).toMatchObject({ text: 'Done' })
})

test('reuses unchanged rows after reconnect while reflecting reordering and title edits', async () => {
  const other = { ...row, id: ThreadId.make('other'), title: 'Other' }

  const initial = {
    threads: [row, other, { ...row, id: ThreadId.make('removed') }],
    preview: false,
  }

  const replacement = {
    threads: [{ ...other, title: 'Renamed' }, { ...row }, { ...row, id: ThreadId.make('added') }],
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

      return [first, yield* Fiber.join(next)] as const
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
  expect(received[1][0].threads[1]).toBe(received[0][0].threads[0])
})
