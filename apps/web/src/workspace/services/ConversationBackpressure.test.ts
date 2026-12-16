import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadFrame, Workspace } from '@harness/contracts/workspace-rpc'
import { Effect, Fiber, Layer, Queue, Stream } from 'effect'
import { RpcClient, RpcSerialization } from 'effect/rpc'

import { ThreadWatch, WorkspaceWatch, workspaceWatches } from './WorkspaceClient.ts'

const thread: ThreadDetail = {
  id: ThreadId.make('active'),
  project: '/work',
  projectName: 'Work',
  title: 'Initial',
  provider: 'Codex',
  status: 'Running',
  lastActivityAt: null,
  sequence: 1,
  runStartedAt: null,
  timeline: [],
  model: 'fixture',
  thinking: 'low',
  speed: 'standard',
}

type Send = (frame: Workspace | ThreadFrame) => Effect.Effect<void>

test('a paused list and detail acknowledge only pulled frames and release pending deliveries on close', () =>
  Effect.gen(function* () {
    const requests = yield* Queue.unbounded<Send>()
    const signals: Array<string> = []

    const protocol = Layer.effect(
      RpcClient.Protocol,
      RpcClient.Protocol.make((write) =>
        Effect.succeed({
          codecFor: RpcSerialization.json.codecFor,
          supportsAck: true,
          supportsTransferables: false,
          send: (clientId, message) => {
            if (message._tag === 'Request') {
              return Queue.offer(requests, (frame) =>
                write(clientId, { _tag: 'Chunk', requestId: message.id, values: [frame] }),
              ).pipe(Effect.asVoid)
            }

            return Effect.sync(() => {
              signals.push(message._tag)
            })
          },
        }),
      ),
    )

    const watches = workspaceWatches(protocol, { token: () => undefined, lock: () => undefined })

    yield* Effect.gen(function* () {
      const list = yield* Stream.toPull(yield* WorkspaceWatch)
      const detail = yield* Stream.toPull((yield* ThreadWatch)(thread.id))
      const first = yield* Effect.forkChild(list, { startImmediately: true })
      const sendList = yield* Queue.take(requests)

      yield* sendList({ threads: [], preview: false })

      yield* Fiber.join(first)

      const opened = yield* Effect.forkChild(detail, { startImmediately: true })
      const sendDetail = yield* Queue.take(requests)

      yield* sendDetail({ _tag: 'Detail', thread })

      yield* Fiber.join(opened)

      expect(signals).toEqual(['Ack', 'Ack'])

      yield* sendList({ threads: [], preview: false, archiveRevision: 2 })

      yield* sendDetail({ _tag: 'Streaming', from: 0, text: 'answer' })

      expect(signals).toEqual(['Ack', 'Ack'])
      expect((yield* detail)[0].streaming).toBe('answer')
      expect(signals).toEqual(['Ack', 'Ack', 'Ack'])

      yield* sendDetail({ _tag: 'Streaming', from: 6, text: '!' })

      expect((yield* list)[0].archiveRevision).toBe(2)
      expect(signals).toEqual(['Ack', 'Ack', 'Ack', 'Ack'])
    }).pipe(Effect.scoped, Effect.provide(watches))

    expect(signals.filter((signal) => signal === 'Ack')).toHaveLength(4)
    expect(signals.filter((signal) => signal === 'Interrupt')).toHaveLength(2)
  }).pipe(Effect.timeout('10 seconds'), Effect.runPromise))
