import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { UserTerminal } from '@harness/contracts/user-terminal'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Queue, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlPlay } from 'effect/ui/html/testing'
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

const mount = Effect.gen(function* () {
  const lists = yield* Queue.unbounded<ReadonlyArray<UserTerminal>>()
  const calls: Array<string> = []

  const client = workspaceHttp(requests).pipe(
    Layer.provide(
      requests.toLayer({
        MarkThreadRead: () => Effect.void,
        GetProviderUsage: () => Effect.succeed({ accounts: [] }),
        GetNewChat: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
        OpenTerminal: () =>
          Effect.sync(() => {
            calls.push('open')

            return first
          }),
        CloseTerminal: ({ terminal }) =>
          Effect.sync(() => {
            calls.push(`close ${terminal}`)
          }),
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

  return { play, listed, calls }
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
      const { play, listed, calls } = yield* mount

      yield* play.click(button('Open the environment panel'))

      yield* play.click(button('Terminal'))

      expect(calls).toEqual([])

      yield* listed([])

      yield* listed([first])

      yield* play.expect(button('Terminal 1')).toHaveAttribute('aria-pressed', 'true')

      yield* play.click(button('Overview'))

      yield* play.click(button('Terminal'))

      yield* listed([first])

      expect(calls).toEqual(['open'])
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

      yield* play.expect(Locator.text('The shell exited with code 3.')).toExist()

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
