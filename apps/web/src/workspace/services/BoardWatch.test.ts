import { expect, test } from 'bun:test'

import { BoardTaskId } from '@harness/contracts/board'
import type { BoardFrame, BoardTarget } from '@harness/contracts/board-view'
import { RoomId, ThreadId } from '@harness/contracts/ids'
import { Effect, Fiber, Stream } from 'effect'
import type { RpcMessage } from 'effect/rpc'
import { TestClock } from 'effect/testing'

import { requestProtocol } from '../../workspace-rpc.test-utils.ts'
import { BoardWatch } from './BoardWatch.ts'
import { workspaceWatches } from './WorkspaceClient.ts'

const room = RoomId.make('room')
const member = ThreadId.make('api')
const task = BoardTaskId.make('task:1')
const scope = { project: '/work', group: 'release', room, member }

const row = (id: BoardTaskId) => ({
  id,
  author: member,
  title: 'Fix the parser',
  ready: true,
  stopped: false,
  state: { _tag: 'Open' as const },
})

const page = (
  revision: number,
  tasks: ReadonlyArray<BoardTaskId>,
  detail?: BoardTaskId,
): Extract<BoardFrame, { _tag: 'Opened' }> => ({
  _tag: 'Opened',
  room,
  revision,
  title: 'Import repair',
  origin: member,
  open: tasks.map(row),
  finished: { tasks: [] },
  attention: [],
  ...(detail && { detail: { ...row(detail), expected: 'A fix', needs: [] } }),
})

const off: BoardFrame = { _tag: 'Off' }

type Exit = Extract<RpcMessage.FromServerEncoded, { readonly _tag: 'Exit' }>['exit']

type Reply = { readonly frames: ReadonlyArray<BoardFrame>; readonly exit?: Exit }

const ended: Exit = { _tag: 'Success', value: null }

const failed = (reason: 'Unavailable' | 'Unauthorized'): Exit => ({
  _tag: 'Failure',
  cause: [{ _tag: 'Fail', error: { _tag: 'WorkspaceError', reason } }],
})

const died = (defect: string): Exit => ({ _tag: 'Failure', cause: [{ _tag: 'Die', defect }] })

const boardServer = (...replies: ReadonlyArray<Reply>) => {
  const requests: Array<readonly [tag: string, payload: unknown]> = []

  const protocol = requestProtocol(({ id, tag, payload }, write) => {
    const { frames, exit } = replies[requests.length] ?? { frames: [] }
    const [head, ...tail] = frames

    requests.push([tag, payload])

    return Effect.andThen(
      head ? write({ _tag: 'Chunk', requestId: id, values: [head, ...tail] }) : Effect.void,
      exit ? write({ _tag: 'Exit', requestId: id, exit }) : Effect.void,
    )
  })

  return {
    requests,
    layer: workspaceWatches(protocol, { token: () => undefined, lock: () => undefined }),
  }
}

const read = (target: BoardTarget) =>
  Effect.gen(function* () {
    const watch = yield* BoardWatch
    const frames: Array<unknown> = []
    let end = 'Open'

    const reading = yield* watch(target).pipe(
      Stream.runForEach((frame) => Effect.sync(() => frames.push(frame))),
      Effect.match({
        onFailure: ({ reason }) => {
          end = reason
        },
        onSuccess: () => {
          end = 'Ended'
        },
      }),
      Effect.forkChild({ startImmediately: true }),
    )

    yield* TestClock.adjust('1 minute')

    yield* Fiber.interrupt(reading)

    return { frames, end }
  })

const run = <A, E>(
  { layer }: ReturnType<typeof boardServer>,
  effect: Effect.Effect<A, E, BoardWatch>,
) => effect.pipe(Effect.provide(layer), Effect.provide(TestClock.layer()), Effect.runPromise)

test('nothing is requested until a reader starts, and only the exact target is sent', async () => {
  const server = boardServer({ frames: [page(1, [task], task)] })

  const channel = {
    ...scope,
    task,
    attention: [{ thread: member, reason: 'Stopped' }],
  }

  await run(
    server,
    Effect.gen(function* () {
      const watch = yield* BoardWatch

      watch(channel)

      yield* TestClock.adjust('1 minute')
    }),
  )

  expect(server.requests).toEqual([])

  await run(server, read(channel))

  expect(server.requests).toEqual([['WatchBoard', { ...scope, task }]])
})

test('each page replaces the previous one as a whole', async () => {
  const frames = [page(1, [task, BoardTaskId.make('task:2')]), page(2, [])]

  expect(await run(boardServer({ frames }), read(scope))).toEqual({ frames, end: 'Open' })
})

test.each([
  ['a failure', failed('Unavailable')],
  ['an end without Off', ended],
  ['an unexpected defect', died('Socket closed')],
])('%s marks the held page once until a fresh page replaces it', async (_, exit) => {
  const server = boardServer(
    { frames: [page(1, [task])], exit },
    { frames: [], exit },
    { frames: [page(2, [])] },
  )

  expect(await run(server, read(scope))).toEqual({
    frames: [page(1, [task]), { ...page(1, [task]), reconnecting: true }, page(2, [])],
    end: 'Open',
  })

  expect(server.requests).toEqual(Array.from({ length: 3 }, () => ['WatchBoard', scope]))
})

test('Off ends the watch without another request, also after a lost connection', async () => {
  const server = boardServer(
    { frames: [page(1, [task])], exit: failed('Unavailable') },
    { frames: [off], exit: ended },
  )

  expect(await run(server, read(scope))).toEqual({
    frames: [page(1, [task]), { ...page(1, [task]), reconnecting: true }, off],
    end: 'Ended',
  })

  expect(server.requests).toHaveLength(2)
})

test('a new watch after Off starts without the page of the old one', async () => {
  const server = boardServer(
    { frames: [page(1, [task]), off], exit: ended },
    { frames: [], exit: failed('Unavailable') },
    { frames: [page(3, [])] },
  )

  const [old, next] = await run(server, Effect.all([read(scope), read(scope)]))

  expect(old).toEqual({ frames: [page(1, [task]), off], end: 'Ended' })
  expect(next).toEqual({ frames: [page(3, [])], end: 'Open' })
})

test.each([
  ['ServerOutdated', died('Unknown request tag: WatchBoard')],
  ['Unauthorized', failed('Unauthorized')],
])('%s stops the watch without a retry or the held page', async (end, exit) => {
  const server = boardServer({ frames: [page(1, [task])], exit })

  expect(await run(server, read(scope))).toEqual({ frames: [page(1, [task])], end })

  expect(server.requests).toHaveLength(1)
})

test.each([
  ['another room', { ...scope, room: RoomId.make('other') }, page(1, [task])],
  ['a task nobody selected', scope, page(1, [task], task)],
  ['another task', { ...scope, task: BoardTaskId.make('task:2') }, page(1, [task], task)],
  ['a selected task without its detail', { ...scope, task }, page(1, [task])],
])('a page for %s is never shown', async (_, target, wrong) => {
  const server = boardServer({ frames: [wrong] }, { frames: [off], exit: ended })

  expect(await run(server, read(target))).toEqual({ frames: [off], end: 'Ended' })
})
