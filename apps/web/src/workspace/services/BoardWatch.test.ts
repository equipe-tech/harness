import { expect, test } from 'bun:test'

import { BoardTaskId } from '@harness/contracts/board'
import type { BoardFrame, BoardTarget } from '@harness/contracts/board-view'
import { RoomId, ThreadId } from '@harness/contracts/ids'
import { Effect, Fiber, Stream } from 'effect'
import type { RpcMessage } from 'effect/rpc'
import { TestClock } from 'effect/testing'

import { requestProtocol } from '../../workspace-rpc.test-utils.ts'
import { BackgroundWatch } from './BackgroundWatch.ts'
import { BoardWatch } from './BoardWatch.ts'
import { workspaceWatches } from './WorkspaceClient.ts'

const room = RoomId.make('room')
const member = ThreadId.make('api')
const task = BoardTaskId.make('task:1')
const scope = { project: '/work', group: 'release', room, member }

const row = (id: BoardTaskId) => ({
  id,
  title: 'Fix the parser',
  ready: true,
  state: { _tag: 'Open' as const },
})

const page = (
  tasks: ReadonlyArray<BoardTaskId>,
  detail?: BoardTaskId,
): Extract<BoardFrame, { _tag: 'Opened' }> => ({
  _tag: 'Opened',
  room,
  open: tasks.map(row),
  finished: { tasks: [] },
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
  effect: Effect.Effect<A, E, BackgroundWatch | BoardWatch>,
) => effect.pipe(Effect.provide(layer), Effect.provide(TestClock.layer()), Effect.runPromise)

test('nothing is requested until a reader starts, and only the exact target is sent', async () => {
  const server = boardServer({ frames: [page([task], task)] })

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
  const frames = [page([task, BoardTaskId.make('task:2')]), page([])]

  expect(await run(boardServer({ frames }), read(scope))).toEqual({ frames, end: 'Open' })
})

test.each([
  ['a failure', failed('Unavailable')],
  ['an end without Off', ended],
  ['an unexpected defect', died('Socket closed')],
])('%s marks the held page once until a fresh page replaces it', async (_, exit) => {
  const server = boardServer(
    { frames: [page([task])], exit },
    { frames: [], exit },
    { frames: [page([])] },
  )

  expect(await run(server, read(scope))).toEqual({
    frames: [page([task]), { ...page([task]), reconnecting: true }, page([])],
    end: 'Open',
  })

  expect(server.requests).toEqual(Array.from({ length: 3 }, () => ['WatchBoard', scope]))
})

test('Off ends the watch without another request, also after a lost connection', async () => {
  const server = boardServer(
    { frames: [page([task])], exit: failed('Unavailable') },
    { frames: [off], exit: ended },
  )

  expect(await run(server, read(scope))).toEqual({
    frames: [page([task]), { ...page([task]), reconnecting: true }, off],
    end: 'Ended',
  })

  expect(server.requests).toHaveLength(2)
})

test('a new watch after Off starts without the page of the old one', async () => {
  const server = boardServer(
    { frames: [page([task]), off], exit: ended },
    { frames: [], exit: failed('Unavailable') },
    { frames: [page([])] },
  )

  const [old, next] = await run(server, Effect.all([read(scope), read(scope)]))

  expect(old).toEqual({ frames: [page([task]), off], end: 'Ended' })
  expect(next).toEqual({ frames: [page([])], end: 'Open' })
})

test.each([
  ['ServerOutdated', died('Unknown request tag: WatchBoard')],
  ['Unauthorized', failed('Unauthorized')],
])('%s stops the watch without a retry or the held page', async (end, exit) => {
  const server = boardServer({ frames: [page([task])], exit })

  expect(await run(server, read(scope))).toEqual({ frames: [page([task])], end })

  expect(server.requests).toHaveLength(1)
})

test('an older server refuses to count the running commands, and is asked once', async () => {
  const server = boardServer({
    frames: [],
    exit: died('Unknown request tag: WatchRunningCommands'),
  })

  const { reason } = await run(
    server,
    Effect.flatMap(BackgroundWatch, ({ running }) =>
      Effect.flip(Stream.runDrain(running([member]))),
    ),
  )

  expect(reason).toBe('ServerOutdated')
  expect(server.requests).toEqual([['WatchRunningCommands', { threads: [member] }]])
})

test.each([
  ['another room', { ...scope, room: RoomId.make('other') }, page([task])],
  ['a task nobody selected', scope, page([task], task)],
  ['another task', { ...scope, task: BoardTaskId.make('task:2') }, page([task], task)],
  ['a selected task without its detail', { ...scope, task }, page([task])],
])('a page for %s is never shown', async (_, target, wrong) => {
  const server = boardServer({ frames: [wrong] }, { frames: [off], exit: ended })

  expect(await run(server, read(target))).toEqual({ frames: [off], end: 'Ended' })
})
