import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Effect, Fiber, Stream } from 'effect'
import type { RpcMessage } from 'effect/rpc'
import { TestClock } from 'effect/testing'

import { requestProtocol } from '../../workspace-rpc.test-utils.ts'
import { PullRequestWatch } from './PullRequestWatch.ts'
import { workspaceWatches } from './WorkspaceClient.ts'

const died = (requestId: string | number, defect: string): RpcMessage.FromServerEncoded => ({
  _tag: 'Exit',
  requestId,
  exit: { _tag: 'Failure', cause: [{ _tag: 'Die', defect }] },
})

const watchesOf = (protocol: ReturnType<typeof requestProtocol>) =>
  workspaceWatches(protocol, { token: () => undefined, lock: () => undefined })

const serverWithoutPullRequests = (asked: Array<string>) =>
  requestProtocol(({ id, tag }, write) => {
    asked.push(tag)

    return write(died(id, `Unknown request tag: ${tag}`))
  })

test('a server without pull requests yields no badges, records or environment, asking once', async () => {
  const asked: Array<string> = []

  await Effect.gen(function* () {
    const watch = yield* PullRequestWatch

    const badges = yield* Stream.runCollect(watch.badges)
    const records = yield* Stream.runCollect(watch.followed)
    const environment = yield* Stream.runCollect(watch.environment(ThreadId.make('alpha')))

    yield* TestClock.adjust('1 minute')

    expect(badges).toEqual([])
    expect(records).toEqual([[]])
    expect(environment).toEqual([null])

    expect(asked).toEqual([
      'WatchPullRequestStatuses',
      'WatchFollowedPullRequests',
      'WatchThreadEnvironment',
    ])
  }).pipe(
    Effect.provide(watchesOf(serverWithoutPullRequests(asked))),
    Effect.provide(TestClock.layer()),
    Effect.runPromise,
  )
})

const restartingServer = (asked: Array<string>) =>
  requestProtocol(({ id, tag }, write) => {
    asked.push(tag)

    if (asked.length === 1) {
      return write(died(id, 'database is closed'))
    }

    const answered = write({ _tag: 'Chunk', requestId: id, values: [[]] })

    return asked.length === 2
      ? Effect.andThen(
          answered,
          write({ _tag: 'Exit', requestId: id, exit: { _tag: 'Success', value: undefined } }),
        )
      : answered
  })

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
    expect(asked).toEqual(Array.from({ length: 3 }, () => 'WatchPullRequestStatuses'))
  }).pipe(
    Effect.provide(watchesOf(restartingServer(asked))),
    Effect.provide(TestClock.layer()),
    Effect.runPromise,
  )
})
