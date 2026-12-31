import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { TestClock } from 'effect/testing'
import { HtmlPlay } from 'effect/ui/html/testing'

import { threadDetail } from './app-scene.test-utils.ts'
import { App } from './App.ts'
import { button } from './button-locator.fixture.ts'
import { mountingHost } from './mounting-host.test-utils.ts'
import {
  live,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
} from './workspace-rpc.test-utils.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { workspaceWatches } from './workspace/services/WorkspaceClient.ts'

const notes: ThreadSummary = {
  id: ThreadId.make('notes'),
  title: 'Notes',
  project: '/suite',
  projectName: 'Suite',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
}

const requests = workspaceRequests('GetProviderUsage', 'GetNewChat', 'ChangeThreadLifecycle')

const client = workspaceHttp(requests).pipe(
  Layer.provide(
    requests.toLayer({
      GetProviderUsage: () => Effect.succeed({ accounts: [] }),
      GetNewChat: () =>
        Effect.succeed({
          model: 'gpt-6.2-sol',
          thinking: 'medium',
          speed: 'standard',
          host: 'fixture',
          projects: [{ path: notes.project, name: notes.projectName }],
          models: [],
          accounts: [],
          quotas: {},
        }),
      ChangeThreadLifecycle: () =>
        Effect.succeed({ state: 'Completed', revision: 'completed', at: 1 }),
    }),
  ),
)

const protocol = workspaceProtocol(live({ threads: [notes], preview: false }), () =>
  live(threadDetail(notes)),
)

test('expires the mounted lifecycle Undo at the six second deadline', () =>
  Effect.gen(function* () {
    const undo = button('Undo')
    const play = yield* HtmlPlay.make(App, { selected: notes.id })

    yield* play.click(button('Complete Notes'))

    yield* play.expect(undo).toBeEnabled()

    yield* TestClock.adjust('5999 millis')

    yield* play.expect(undo).toBeEnabled()

    yield* TestClock.adjust('1 millis')

    yield* play.expect(undo).toBeAbsent()
  }).pipe(
    Effect.scoped,
    Effect.provide([
      client,
      workspaceWatches(protocol, { token: () => undefined, lock: () => undefined }),
      KeyValueStore.layerMemory,
      mountingHost,
      RememberThread.toLayer(() => Effect.void),
    ]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
