import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { UserTerminal } from '@harness/contracts/user-terminal'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Queue, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { threadDetail } from './app-scene.test-utils.ts'
import { App } from './App.ts'
import { button } from './button-locator.fixture.ts'
import {
  live,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
} from './workspace-rpc.test-utils.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { TerminalWatch } from './workspace/services/TerminalWatch.ts'
import { workspaceWatches } from './workspace/services/WorkspaceClient.ts'

const id = ThreadId.make('alpha')

const detail = threadDetail({
  id,
  title: 'Ship the parser',
  project: '/work/app',
  projectName: 'app',
  status: 'Idle',
  provider: 'Codex',
  lastActivityAt: null,
})

const requests = workspaceRequests(
  'MarkThreadRead',
  'GetProviderUsage',
  'GetNewChat',
  'OpenTerminal',
  'CloseTerminal',
)

const first: UserTerminal = { id: 'first', number: 1, status: 'Running' }

const settled = <A>(queue: Queue.Queue<A>, value: A) =>
  Queue.offer(queue, value).pipe(Effect.andThen(TestHost.settle))

const mount = Effect.gen(function* () {
  const lists = yield* Queue.unbounded<ReadonlyArray<UserTerminal>>()
  const calls: Array<string> = []
  const replies = yield* Queue.unbounded<UserTerminal>()
  const closes = yield* Queue.unbounded<WorkspaceError | null>()

  const client = workspaceHttp(requests).pipe(
    Layer.provide(
      requests.toLayer({
        MarkThreadRead: () => Effect.void,
        GetProviderUsage: () => Effect.succeed({ accounts: [] }),
        GetNewChat: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
        OpenTerminal: ({ onlyFirst }) =>
          Effect.sync(() => {
            calls.push(onlyFirst ? 'open first' : 'open')
          }).pipe(Effect.andThen(Queue.take(replies))),
        CloseTerminal: ({ terminal }) =>
          Effect.sync(() => {
            calls.push(`close ${terminal}`)
          }).pipe(
            Effect.andThen(Queue.take(closes)),
            Effect.flatMap((error) => (error ? Effect.fail(error) : Effect.void)),
          ),
      }),
    ),
  )

  const watches = workspaceWatches(
    workspaceProtocol(live({ preview: false, threads: [detail] }), () => live(detail)),
    { token: () => undefined, lock: () => undefined },
  )

  const app = App.pipe(
    Component.provide(
      Layer.mergeAll(
        client,
        watches,
        RememberThread.toLayer(() => Effect.void),
        KeyValueStore.layerMemory,
      ).pipe(
        Layer.merge(
          Layer.succeed(TerminalWatch, {
            list: () => Stream.fromQueue(lists),
            screen: () => Stream.never,
          }),
        ),
      ),
    ),
  )

  const play = yield* HtmlPlay.make(app, { selected: id })

  const listed = (terminals: ReadonlyArray<UserTerminal>) =>
    Queue.offer(lists, terminals).pipe(Effect.andThen(TestHost.settle))

  return {
    play,
    listed,
    calls,
    opened: (terminal: UserTerminal) => settled(replies, terminal),
    refusedClose: settled(closes, new WorkspaceError({ reason: 'Unavailable' })),
  }
})

const run = <A, E>(effect: Effect.Effect<A, E, Effect.Services<typeof mount>>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

test('opens one shell in an empty thread and none when the thread already has one', () =>
  run(
    Effect.gen(function* () {
      const { play, listed, calls, opened } = yield* mount

      yield* play.click(button('Open the environment panel'))

      yield* play.click(button('Terminal'))

      expect(calls).toEqual([])

      yield* listed([])

      yield* listed([first])

      yield* opened(first)

      yield* play.expect(button('Terminal 1')).toHaveAttribute('aria-pressed', 'true')

      yield* play.click(button('Overview'))

      yield* play.click(button('Terminal'))

      yield* listed([first])

      expect(calls).toEqual(['open first'])
    }),
  ))

test('asks before it closes a running shell, closes a finished one at once and leaves the empty tab', () =>
  run(
    Effect.gen(function* () {
      const { play, listed, calls } = yield* mount
      const failed: UserTerminal = { id: 'second', number: 2, status: 'Exited', exitCode: 3 }

      yield* play.click(button('Open the environment panel'))

      yield* play.click(button('Terminal'))

      yield* listed([first, failed])

      yield* play.expect(Locator.text('The shell exited with code 3.', { exact: false })).toExist()

      yield* play.click(button('Close Terminal 2'))

      expect(calls).toEqual(['close second'])

      yield* listed([first])

      yield* play.click(button('Close Terminal 1'))

      expect(calls).toEqual(['close second'])

      yield* play.click(button('Close terminal'))

      expect(calls).toEqual(['close second', 'close first'])

      yield* listed([])

      yield* play.expect(button('Overview')).toHaveAttribute('aria-pressed', 'true')

      expect(calls).not.toContain('open')
    }),
  ))

const second: UserTerminal = { id: 'second', number: 2, status: 'Running' }
const third: UserTerminal = { id: 'third', number: 3, status: 'Running' }

const twoTerminals = Effect.gen(function* () {
  const mounted = yield* mount
  const { play, listed } = mounted

  yield* play.click(button('Open the environment panel'))

  yield* play.click(button('Terminal'))

  yield* listed([first, second])

  yield* play.click(button('Terminal 1'))

  return mounted
})

test('keeps the current terminal on screen until the new one is listed', () =>
  run(
    Effect.gen(function* () {
      const { play, listed, opened } = yield* twoTerminals

      yield* play.click(button('New terminal'))

      yield* opened(third)

      yield* play.expect(button('Terminal 1')).toHaveAttribute('aria-pressed', 'true')

      yield* listed([first, second, third])

      yield* play.expect(button('Terminal 3')).toHaveAttribute('aria-pressed', 'true')
    }),
  ))

test('keeps a terminal that the user picked while a new one was opening', () =>
  run(
    Effect.gen(function* () {
      const { play, listed, opened } = yield* twoTerminals

      yield* play.click(button('New terminal'))

      yield* play.click(button('Terminal 2'))

      yield* listed([first, second, third])

      yield* opened(third)

      yield* play.expect(button('Terminal 2')).toHaveAttribute('aria-pressed', 'true')
    }),
  ))

test('keeps New terminal disabled when a close fails before the open answers', () =>
  run(
    Effect.gen(function* () {
      const { play, listed, refusedClose } = yield* mount

      yield* play.click(button('Open the environment panel'))

      yield* play.click(button('Terminal'))

      yield* listed([first, { ...second, status: 'Exited', exitCode: 1 }])

      yield* play.click(button('New terminal'))

      yield* play.click(button('Close Terminal 2'))

      yield* refusedClose

      yield* play.expect(HtmlLocator.role('alert')).toExist()

      yield* play.expect(button('New terminal')).toBeDisabled()
    }),
  ))

test('drops the close question when the terminal is gone', () =>
  run(
    Effect.gen(function* () {
      const { play, listed } = yield* twoTerminals

      yield* play.click(button('Close Terminal 1'))

      expect(play.root.model()?.terminals.closing).toBe('first')

      yield* listed([second])

      expect(play.root.model()?.terminals.closing).toBeNull()
    }),
  ))
