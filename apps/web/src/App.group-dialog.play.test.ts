import { expect, test } from 'bun:test'

import type { GroupThreads } from '@harness/contracts/coordination'
import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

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

const docs = { ...api, id: ThreadId.make('docs'), title: 'Docs' }
const requests = workspaceRequests('EditThreadGroup', 'GetNewChat', 'GetProviderUsage')

const opened = Effect.gen(function* () {
  const received: Array<typeof GroupThreads.Type> = []

  const client = workspaceHttp(requests).pipe(
    Layer.provide(
      requests.toLayer({
        GetNewChat: unavailable,
        GetProviderUsage: unavailable,
        EditThreadGroup: (request) => {
          received.push(request)

          return Effect.fail(new WorkspaceError({ reason: 'InvalidSettings' }))
        },
      }),
    ),
  )

  const app = App.pipe(
    Component.provide(
      Layer.mergeAll(
        client,
        workspaceWatches(
          workspaceProtocol(live({ preview: false, threads: [api, docs] }), () =>
            live(threadDetail(api)),
          ),
          { token: () => undefined, lock: () => undefined },
        ),
        RememberThread.toLayer(() => Effect.void),
        KeyValueStore.layerMemory,
      ),
    ),
  )

  const play = yield* HtmlPlay.make(app, { selected: api.id })

  yield* play.click(button('Select Docs'))

  yield* play.click(button('Selection options'))

  yield* play.click(HtmlLocator.role('menuitem', { name: 'New group…' }))

  return { play, received }
})

const run = <A, E>(effect: Effect.Effect<A, E, Effect.Services<typeof opened>>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const name = HtmlLocator.label('Group name')
const radio = (label: string) => HtmlLocator.role('radio', { name: label })

test('creates a group with the icon and color picked in the dialog and can clear them after a refusal', () =>
  run(
    Effect.gen(function* () {
      const { play, received } = yield* opened

      yield* play.click(radio('Blue'))

      yield* play.type(HtmlLocator.label('Search icons'), 'LAUNCH')

      yield* play.expect(radio('Bolt')).toBeAbsent()

      yield* play.click(radio('Rocket'))

      yield* play.type(name, 'Release ')

      yield* play.click(button('Create group'))

      yield* play.expect(HtmlLocator.role('alert')).toExist()

      yield* play.click(button('Remove icon'))

      yield* play.expect(button('Remove icon')).toBeAbsent()

      yield* play.click(button('Create group'))

      yield* play.expect(HtmlLocator.role('alert')).toExist()

      const create: typeof GroupThreads.Type = {
        project: '/service',
        action: 'create',
        name: 'Release',
        threads: [docs.id],
        expectedMemberships: [{ thread: docs.id, group: null }],
      }

      expect(received).toEqual([{ ...create, look: { glyph: 'rocket', color: 'blue' } }, create])
    }),
  ))

test('Cancel closes the dialog, keeps the selection and sends nothing', () =>
  run(
    Effect.gen(function* () {
      const { play, received } = yield* opened

      yield* play.type(name, 'Ship')

      yield* play.click(button('Cancel'))

      yield* play.expect(name).toBeAbsent()

      yield* play.expect(button('Clear selection')).toExist()

      expect(received).toEqual([])
    }),
  ))
