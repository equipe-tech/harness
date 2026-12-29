import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Exit, Layer } from 'effect'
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
  unavailable,
} from './workspace-rpc.test-utils.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { workspaceWatches } from './workspace/services/WorkspaceClient.ts'

const api: ThreadSummary = {
  id: ThreadId.make('api'),
  project: '/service',
  projectName: 'Service',
  provider: 'Codex',
  title: 'API',
  lastActivityAt: null,
  status: 'Idle',
}

const threads: ReadonlyArray<ThreadSummary> = [
  api,
  { ...api, id: ThreadId.make('docs'), title: 'Docs' },
  { ...api, id: ThreadId.make('build'), title: 'Build', group: { id: 'release', name: 'Release' } },
  { ...api, id: ThreadId.make('draft'), title: 'Draft', status: 'Running', starting: true },
]

const requests = workspaceRequests('GetNewChat', 'GetProviderUsage', 'GetThreadLocation')

const opened = Effect.gen(function* () {
  const picked: Array<string> = []

  const client = workspaceHttp(requests).pipe(
    Layer.provide(
      requests.toLayer({
        GetNewChat: unavailable,
        GetProviderUsage: unavailable,
        GetThreadLocation: unavailable,
      }),
    ),
  )

  const app = App.pipe(
    Component.provide(
      Layer.mergeAll(
        client,
        workspaceWatches(
          workspaceProtocol(live({ preview: false, threads }), () => live(threadDetail(api))),
          { token: () => undefined, lock: () => undefined },
        ),
        RememberThread.toLayer(({ id }) => Effect.sync(() => void picked.push(id))),
        KeyValueStore.layerMemory,
      ),
    ),
  )

  return { play: yield* HtmlPlay.make(app, { selected: api.id }), picked }
})

const withApp = <A, E>(body: (app: Effect.Success<typeof opened>) => Effect.Effect<A, E>) =>
  opened.pipe(
    Effect.flatMap(body),
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const menu = HtmlLocator.role('menu')
const menuOf = (entry: string) => Locator.inside(Locator.className(entry), menu)
const rename = HtmlLocator.role('menuitem', { name: 'Rename thread' })
const ungroup = HtmlLocator.role('menuitem', { name: 'Ungroup…' })
const settings = HtmlLocator.role('menuitem', { name: 'Project settings' })
const renameField = HtmlLocator.label('Rename Docs')
const pointer = { x: 40, y: 60, pointerType: 'mouse' }

for (const [heading, options, choice] of [
  ['Docs', 'Docs options', rename],
  ['Release, 1 thread', 'Group options for Release', ungroup],
  ['Service', 'Service options', settings],
] as const) {
  test(`a right click on ${heading} opens the menu of its options button at the pointer`, () =>
    withApp(({ play, picked }) =>
      Effect.gen(function* () {
        yield* play.fire(button(heading), 'contextmenu', pointer)

        yield* play.expect(choice).toExist()

        yield* play.expect(menu).toHaveAttribute('data-align', 'start')

        yield* play.keydown(menu, 'Escape')

        yield* play.expect(menu).toBeAbsent()

        yield* play.click(button(options))

        yield* play.expect(choice).toExist()

        yield* play.expect(menu).toHaveAttribute('data-align', 'end')

        yield* play.expect(button('Clear selection')).toBeAbsent()

        expect(picked).toEqual([])
      }),
    ))
}

test('keeps the alignment of each open menu while another one opens', () =>
  withApp(({ play }) =>
    Effect.gen(function* () {
      yield* play.fire(button('Docs'), 'contextmenu', pointer)

      yield* play.click(button('Service options'))

      yield* play.expect(menuOf('thread-entry')).toHaveAttribute('data-align', 'start')

      yield* play.fire(button('Release, 1 thread'), 'contextmenu', pointer)

      yield* play.expect(menuOf('thread-group-entry')).toHaveAttribute('data-align', 'start')

      yield* play
        .expect(Locator.className('project-options-menu'))
        .toHaveAttribute('data-align', 'end')
    }),
  ))

test('opens the row menu from the keyboard and leaves starting and renamed rows to the browser', () =>
  withApp(({ play }) =>
    Effect.gen(function* () {
      yield* play.keydown(button('Docs'), 'F10', { shift: true })

      yield* play.click(rename)

      const renaming = yield* Effect.exit(play.fire(renameField, 'contextmenu', pointer))

      yield* play.expect(renameField).toExist()

      yield* play.expect(button('Draft')).toExist()

      const starting = yield* Effect.exit(play.fire(button('Draft'), 'contextmenu', pointer))

      expect([renaming, starting].map(Exit.isFailure)).toEqual([true, true])
    }),
  ))
