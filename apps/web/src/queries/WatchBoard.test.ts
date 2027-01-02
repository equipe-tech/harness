import { expect, test } from 'bun:test'

import type { BoardTarget } from '@harness/contracts/board-view'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, Fiber, Layer, Queue, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { TestClock } from 'effect/testing'
import { Query } from 'effect/ui'

import { openedBoard, parserTask, releaseBoard } from '../workspace/board-page.fixture.ts'
import { BoardWatch } from '../workspace/services/BoardWatch.ts'
import type { WatchedBoard } from '../workspace/services/BoardWatch.ts'
import { WatchBoard } from './WatchBoard.ts'

const { room, member } = releaseBoard
const target = { project: '/work', group: 'release', room, member }
const off: WatchedBoard = { _tag: 'Off' }

const boards = () => {
  const watches: Array<{
    readonly target: BoardTarget
    readonly pages: Queue.Queue<WatchedBoard>
  }> = []

  let closed = 0

  const source = Layer.succeed(BoardWatch, (wanted) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const pages = yield* Queue.unbounded<WatchedBoard>()

        watches.push({ target: wanted, pages })

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed += 1
          }),
        )

        return Stream.fromQueue(pages).pipe(Stream.takeUntil(({ _tag }) => _tag === 'Off'))
      }),
    ),
  )

  const send = (...pages: ReadonlyArray<WatchedBoard>) =>
    Effect.gen(function* () {
      for (const page of pages) {
        const watch = watches.at(-1)

        if (watch) {
          yield* Queue.offer(watch.pages, page)
        }

        yield* TestClock.adjust(0)
      }
    })

  return {
    watches,
    send,
    closed: () => closed,
    layer: WatchBoard.layer.pipe(
      Layer.provide(source),
      Layer.merge(Query.layer()),
      Layer.provideMerge(TestClock.layer()),
    ),
  }
}

const follow = (wanted: BoardTarget) =>
  Effect.gen(function* () {
    const seen: Array<string> = []

    const fiber = yield* WatchBoard.changes(wanted).pipe(
      Stream.runForEach((result) =>
        Effect.sync(() => {
          if (AsyncResult.isSuccess(result) && !result.waiting) {
            seen.push(result.value.page._tag)
          }
        }),
      ),
      Effect.forkChild({ startImmediately: true }),
    )

    yield* TestClock.adjust(0)

    return { seen, leave: Fiber.interrupt(fiber) }
  })

const run = <A, E>(
  { layer }: ReturnType<typeof boards>,
  effect: Effect.Effect<A, E, Layer.Success<typeof layer>>,
) => Effect.runPromise(effect.pipe(Effect.provide(layer)))

test('a Board that ends after a page is empty at once and unloaded one second later', async () => {
  const board = boards()

  await run(
    board,
    Effect.gen(function* () {
      const { seen } = yield* follow(target)

      yield* board.send(openedBoard(), off)

      expect(seen).toEqual(['Opened', 'Ended'])

      yield* TestClock.adjust('999 millis')

      expect(seen).toEqual(['Opened', 'Ended'])

      yield* TestClock.adjust('1 millis')

      expect(seen).toEqual(['Opened', 'Ended', 'Off'])

      yield* TestClock.adjust('1 hour')

      expect(seen).toHaveLength(3)
      expect(board.watches).toHaveLength(1)
    }),
  )
})

test('a Board that refuses its first page is unloaded at once, also on request', async () => {
  const board = boards()

  await run(
    board,
    Effect.gen(function* () {
      const { seen } = yield* follow(target)

      yield* board.send(off)

      expect(seen).toEqual(['Off'])

      yield* WatchBoard.invalidate(target)

      yield* TestClock.adjust(0)

      yield* board.send(off)

      expect(board.watches).toHaveLength(2)

      yield* WatchBoard.invalidate(target)

      yield* TestClock.adjust(0)

      yield* board.send(openedBoard(), off)

      expect(seen.slice(-2)).toEqual(['Opened', 'Ended'])
      expect(seen.slice(0, -2)).not.toContain('Ended')
    }),
  )
})

test.each([
  ['another reader', { ...target, member: ThreadId.make('web') }],
  ['another task', { ...target, task: parserTask }],
])('%s cancels the wait, and the old Board never answers again', async (_, next) => {
  const board = boards()

  await run(
    board,
    Effect.gen(function* () {
      const before = yield* follow(target)

      yield* board.send(openedBoard(), off)

      yield* TestClock.adjust('500 millis')

      const after = yield* follow(next)

      yield* before.leave

      yield* board.send(openedBoard())

      yield* TestClock.adjust('1 hour')

      expect(before.seen).toEqual(['Opened', 'Ended'])
      expect(after.seen).toEqual(['Opened'])
      expect(board.watches.map((watch) => watch.target)).toEqual([target, next])
      expect(board.closed()).toBe(1)
      expect(AsyncResult.isInitial(yield* WatchBoard.peek(target))).toBe(true)
    }),
  )
})

test('Load again during the wait replaces it', async () => {
  const board = boards()

  await run(
    board,
    Effect.gen(function* () {
      const { seen } = yield* follow(target)

      yield* board.send(openedBoard(), off)

      yield* WatchBoard.invalidate(target)

      yield* TestClock.adjust(0)

      yield* board.send(openedBoard())

      yield* TestClock.adjust('1 hour')

      expect(seen).toEqual(['Opened', 'Ended', 'Opened'])
    }),
  )
})
