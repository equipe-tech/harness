import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { App } from './App.ts'
import { button } from './button-locator.fixture.ts'
import { defaultPreferences } from './settings/preferences.ts'
import {
  live,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
} from './workspace-rpc.test-utils.ts'
import { blankNewChatDraft } from './workspace/new-chat-draft.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { workspaceWatches } from './workspace/services/WorkspaceClient.ts'

const project = '/work/atlas'

const requests = workspaceRequests(
  'CreateThread',
  'GetNewChat',
  'GetProjectCheckout',
  'GetProviderUsage',
  'GetThreadRules',
)

const model = (id: string, name: string, provider: 'Claude' | 'Codex') => ({
  id,
  name,
  provider,
  thinkingLevels: ['medium'],
  speeds: ['standard'],
})

const app = (create: (request: CreateThread) => Effect.Effect<ThreadId, WorkspaceError>) =>
  App.pipe(
    Component.provide(
      Layer.mergeAll(
        workspaceHttp(requests).pipe(
          Layer.provide(
            requests.toLayer({
              CreateThread: create,
              GetNewChat: () =>
                Effect.succeed({
                  model: 'sol',
                  thinking: 'medium',
                  speed: 'standard',
                  host: 'fixture',
                  projects: [{ path: project, name: 'atlas' }],
                  models: [
                    model('sol', 'Sol', 'Codex'),
                    model('luna', 'Luna', 'Codex'),
                    model('opus', 'Opus', 'Claude'),
                  ],
                  accounts: [],
                  quotas: {},
                }),
              GetProjectCheckout: () =>
                Effect.succeed({ project, current: 'main', branches: ['main'], worktrees: [] }),
              GetProviderUsage: () => Effect.succeed({ accounts: [] }),
              GetThreadRules: () =>
                Effect.succeed({ inactivityDays: null, merged: false, coordination: true }),
            }),
          ),
        ),
        workspaceWatches(
          workspaceProtocol(live({ threads: [], preview: false }), () => live(missing)),
          { token: () => undefined, lock: () => undefined },
        ),
        RememberThread.toLayer(() => Effect.void),
        KeyValueStore.layerMemory,
      ),
    ),
  )

const missing = {
  id: ThreadId.make('missing'),
  title: 'Missing',
  project,
  projectName: 'atlas',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
  sequence: 0,
  runStartedAt: null,
  timeline: [],
  model: 'sol',
  thinking: 'medium',
  speed: 'standard',
} as const

const opus = HtmlLocator.role('option', { name: 'Opus' })
const shift = { shift: true, button: 0 }

test('a lost reply is sent again as the same start, so each picked model has one thread', async () => {
  const sent: Array<CreateThread> = []
  const threads = new Map<string, string>()

  const create = (request: CreateThread) =>
    Effect.suspend(() => {
      const known = threads.has(request.inputId)

      sent.push(request)

      threads.set(request.inputId, request.model)

      return request.model === 'opus' && !known
        ? Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))
        : Effect.succeed(ThreadId.make(request.inputId))
    })

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(app(create), {
      selected: null,
      initialPreferences: defaultPreferences,
      initialNewChatDraft: {
        ...blankNewChatDraft,
        project,
        message: { text: 'Review the import', mentions: [] },
      },
    })

    yield* play.expect(button('Send message')).toBeDisabled(false)

    yield* play.click(Locator.className('model-selector'))

    yield* play.fire(opus, 'mousedown', shift)

    yield* play.fire(opus, 'click', shift)

    yield* play.expect(button('Send to 2 models')).toExist()

    const search = HtmlLocator.placeholder('Search models')

    yield* play.type(search, 'Luna')

    yield* play.keydown(search, 'Enter', { shift: true })

    yield* play.click(button('Send to 3 models'))

    yield* play.expect(button('Send to 1 model')).toBeDisabled(false)

    yield* play.expect(Locator.text('Started 2 threads in background')).toExist()

    yield* play.click(button('Send to 1 model'))

    yield* play.expect(Locator.text('Started 1 thread in background')).toExist()

    yield* play.expect(button('Send to 1 model')).toBeDisabled()
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(sent.map((request) => request.model)).toEqual(['sol', 'opus', 'luna', 'opus'])

  expect([...threads.values()]).toEqual(['sol', 'opus', 'luna'])
})
