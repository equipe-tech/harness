import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Effect, Fiber, Layer, Stream } from 'effect'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import { TestClock } from 'effect/testing'

import { PullRequestWatch, workspaceWatches } from './WorkspaceClient.ts'

const serverWithoutPullRequests = (asked: Array<string>) =>
  Layer.effect(
    RpcClient.Protocol,
    RpcClient.Protocol.make((write) =>
      Effect.succeed({
        codecFor: RpcSerialization.json.codecFor,
        supportsAck: false,
        supportsTransferables: false,
        send: (clientId, request) => {
          if (request._tag !== 'Request') {
            return Effect.void
          }

          asked.push(request.tag)

          return write(clientId, {
            _tag: 'Exit',
            requestId: request.id,
            exit: {
              _tag: 'Failure',
              cause: [{ _tag: 'Die', defect: `Unknown request tag: ${request.tag}` }],
            },
          })
        },
      }),
    ),
  )

test('a server without pull requests yields no badges and no environment, asking once', async () => {
  const asked: Array<string> = []

  await Effect.gen(function* () {
    const watch = yield* PullRequestWatch

    const badges = yield* Stream.runCollect(watch.badges)
    const environment = yield* Stream.runCollect(watch.environment(ThreadId.make('alpha')))

    yield* TestClock.adjust('1 minute')

    expect(badges).toEqual([])
    expect(environment).toEqual([null])
    expect(asked).toEqual(['WatchPullRequests', 'WatchThreadEnvironment'])
  }).pipe(
    Effect.provide(
      workspaceWatches(serverWithoutPullRequests(asked), {
        token: () => undefined,
        lock: () => undefined,
      }),
    ),
    Effect.provide(TestClock.layer()),
    Effect.runPromise,
  )
})

const restartingServer = (asked: Array<string>) =>
  Layer.effect(
    RpcClient.Protocol,
    RpcClient.Protocol.make((write) =>
      Effect.succeed({
        codecFor: RpcSerialization.json.codecFor,
        supportsAck: false,
        supportsTransferables: false,
        send: (clientId, request) => {
          if (request._tag !== 'Request') {
            return Effect.void
          }

          asked.push(request.tag)

          if (asked.length === 1) {
            return write(clientId, {
              _tag: 'Exit',
              requestId: request.id,
              exit: { _tag: 'Failure', cause: [{ _tag: 'Die', defect: 'database is closed' }] },
            })
          }

          const answered = write(clientId, {
            _tag: 'Chunk',
            requestId: request.id,
            values: [[]],
          })

          return asked.length === 2
            ? Effect.andThen(
                answered,
                write(clientId, {
                  _tag: 'Exit',
                  requestId: request.id,
                  exit: { _tag: 'Success', value: undefined },
                }),
              )
            : answered
        },
      }),
    ),
  )

test('asks for badges again after a server failure and after the stream ends', async () => {
  const asked: Array<string> = []

  await Effect.gen(function* () {
    const watch = yield* PullRequestWatch

    const badges = yield* Effect.forkChild(watch.badges.pipe(Stream.take(2), Stream.runCollect), {
      startImmediately: true,
    })

    yield* TestClock.adjust('5 seconds')

    yield* TestClock.adjust('5 seconds')

    expect(yield* Fiber.join(badges)).toEqual([[], []])
    expect(asked).toEqual(['WatchPullRequests', 'WatchPullRequests', 'WatchPullRequests'])
  }).pipe(
    Effect.provide(
      workspaceWatches(restartingServer(asked), {
        token: () => undefined,
        lock: () => undefined,
      }),
    ),
    Effect.provide(TestClock.layer()),
    Effect.runPromise,
  )
})
