import { RunId, ThreadId } from '@harness/contracts/ids'
import type { CreateThread, ThreadDetail } from '@harness/contracts/workspace-rpc'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Queue, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { BrowserHost } from 'effect/ui/html'

import { App } from './App.ts'
import { fixtureNodes } from './desktop-environments.fixture.ts'
import { mountDesktop } from './desktop-environments.ts'
import { defaultPreferences } from './settings/preferences.ts'
import {
  live,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
} from './workspace-rpc.test-utils.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { workspaceWatches } from './workspace/services/WorkspaceClient.ts'

const project = '/work/harness'
const settings = { model: 'gpt-6.2-sol', thinking: 'medium', speed: 'standard' }
const startedAt = Date.UTC(2026, 0, 5, 12)

const requests = workspaceRequests(
  'CreateThread',
  'GetNewChat',
  'GetProjectCheckout',
  'GetProviderUsage',
  'GetThreadRules',
  'ListSkills',
  'MarkThreadRead',
)

const starting = (request: CreateThread): ThreadDetail => ({
  ...settings,
  id: ThreadId.make('starting'),
  title: request.text,
  project,
  projectName: 'harness',
  provider: 'Codex',
  host: 'fixture',
  status: 'Running',
  starting: true,
  lastActivityAt: startedAt,
  sequence: 0,
  runStartedAt: null,
  timeline: [],
  startup: { request, revision: 0, progress: { steps: [{ step: 'Project', startedAt }] } },
})

const other: ThreadDetail = {
  ...settings,
  id: ThreadId.make('other'),
  title: 'Import customers',
  project,
  projectName: 'harness',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: startedAt,
  sequence: 1,
  runStartedAt: null,
  timeline: [
    { _tag: 'Message', sequence: 1, role: 'User', text: 'Import them', sentAt: startedAt },
  ],
}

const running = (request: CreateThread): ThreadDetail => {
  const { starting: _starting, startup: _startup, ...thread } = starting(request)

  return {
    ...thread,
    sequence: 2,
    runId: RunId.make('run'),
    runStartedAt: startedAt,
    timeline: [
      {
        _tag: 'Message',
        sequence: 1,
        role: 'User',
        text: request.text,
        sentAt: startedAt,
        inputId: request.inputId,
      },
    ],
  }
}

const failed = (request: CreateThread): ThreadDetail => ({
  ...starting(request),
  status: 'Failed',
  startup: {
    request,
    revision: 0,
    failure: 'Unavailable',
    progress: { steps: [{ step: 'Project', startedAt }], endedAt: startedAt + 100 },
  },
})

const root = document.createElement('div')

root.id = 'app'

document.body.append(root)

Effect.gen(function* () {
  const submitted = yield* Deferred.make<CreateThread>()
  const accepted = yield* Deferred.make<ThreadId>()
  const details = yield* Queue.unbounded<ThreadDetail>()

  const client = workspaceHttp(requests).pipe(
    Layer.provide(
      requests.toLayer({
        CreateThread: (request) =>
          Deferred.succeed(submitted, request).pipe(Effect.andThen(Deferred.await(accepted))),
        GetNewChat: () =>
          Effect.succeed({
            ...settings,
            host: 'fixture',
            projects: [{ path: project, name: 'harness' }],
            models: [
              {
                id: settings.model,
                name: settings.model,
                provider: 'Codex' as const,
                thinkingLevels: ['medium'],
                speeds: ['standard'],
                contextWindow: 272_000,
              },
            ],
            accounts: [],
            quotas: {},
          }),
        GetProjectCheckout: () =>
          Effect.succeed({ project, current: 'main', branches: ['main'], worktrees: [] }),
        GetProviderUsage: () => Effect.succeed({ accounts: [] }),
        GetThreadRules: () =>
          Effect.succeed({ inactivityDays: null, merged: false, coordination: true }),
        ListSkills: () => Effect.succeed([]),
        MarkThreadRead: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
      }),
    ),
  )

  const services = Layer.mergeAll(
    client,
    workspaceWatches(
      workspaceProtocol(live({ threads: [other], preview: false }), (id) =>
        id === other.id ? live(other) : Stream.fromQueue(details),
      ),
      { token: () => undefined, lock: () => undefined },
    ),
    RememberThread.toLayer(() => Effect.void),
    KeyValueStore.layerMemory,
  )

  const desktop = document.body.hasAttribute('data-environments') || location.search === '?desktop'

  const open = desktop
    ? mountDesktop(root, fixtureNodes(other), new AbortController().signal)
    : BrowserHost.mountEffect(App, { selected: null, initialPreferences: defaultPreferences }, root)

  yield* open.pipe(Effect.provideContext(yield* Layer.build(services)))

  const show = (detail: (request: CreateThread) => ThreadDetail) =>
    Deferred.await(submitted).pipe(
      Effect.flatMap((request) => Queue.offer(details, detail(request))),
    )

  const phases = {
    open: Deferred.succeed(accepted, ThreadId.make('starting')),
    prepare: show(starting),
    fail: show(failed),
    run: show(running),
  }

  for (const [name, change] of Object.entries(phases)) {
    document.addEventListener(name, () => {
      Effect.runFork(change)
    })
  }

  return yield* Effect.never
}).pipe(Effect.scoped, Effect.runFork)
