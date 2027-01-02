import { EnvironmentId, RunId, ThreadId } from '@harness/contracts/ids'
import { workspaceEnvironment } from '@harness/contracts/workspace-environment'
import type { CreateThread, ThreadDetail } from '@harness/contracts/workspace-rpc'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Queue, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { BrowserHost } from 'effect/ui/html'

import { pairedEnvironment } from './access.fixture.ts'
import { openAccess, storeAccess } from './Access.ts'
import { AppMessage } from './app-state.ts'
import { App } from './App.ts'
import { fixtureNodes } from './desktop-environments.fixture.ts'
import { mountDesktop } from './desktop-environments.ts'
import { loadBackgroundImage } from './settings/background-image.ts'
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
  'GetThreadLocation',
  'GetThreadRules',
  'ListProjects',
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

const pairedWindow = () => {
  if (!localStorage.getItem('harness/session')) {
    storeAccess(
      '1893456000000.v1.' + 'b'.repeat(43),
      'bound',
      workspaceEnvironment(EnvironmentId.make(pairedEnvironment.id)),
    )
  }

  globalThis.harnessDesktop = {
    onFlushDrafts: (flush) => {
      document.addEventListener('flush', () => {
        void flush().then((saved) => {
          document.body.dataset.flushed = String(saved)
        })
      })

      return () => undefined
    },
  }

  return openAccess()
}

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
        GetThreadLocation: () => Effect.succeed({ path: project, branch: 'main' }),
        ListProjects: () => Effect.succeed([]),
        ListSkills: () => Effect.succeed([]),
        MarkThreadRead: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
      }),
    ),
  )

  const paired = document.body.hasAttribute('data-paired')
  const lifetime = paired ? pairedWindow() : new AbortController()

  const memory = document.body.hasAttribute('data-full-storage')
    ? Layer.effect(
        KeyValueStore.KeyValueStore,
        Effect.map(KeyValueStore.KeyValueStore, (store) => ({
          ...store,
          set: (key: string) =>
            Effect.fail(
              new KeyValueStore.KeyValueStoreError({
                method: 'set',
                key,
                message: 'Storage is full',
              }),
            ),
        })),
      ).pipe(Layer.provide(KeyValueStore.layerMemory))
    : KeyValueStore.layerMemory

  const services = Layer.mergeAll(
    client,
    workspaceWatches(
      workspaceProtocol(live({ threads: [other], preview: false }), (id) =>
        id === other.id ? live(other) : Stream.fromQueue(details),
      ),
      { token: () => undefined, lock: () => undefined },
    ),
    RememberThread.toLayer(() => Effect.void),
    'storage' in lifetime ? KeyValueStore.layerStorage(() => lifetime.storage) : memory,
  )

  const desktop = document.body.hasAttribute('data-environments') || location.search === '?desktop'

  const open = desktop
    ? mountDesktop(root, fixtureNodes(other), lifetime.signal)
    : BrowserHost.mountEffect(App, { selected: null, initialPreferences: defaultPreferences }, root)

  const context = yield* Layer.build(services)

  if (document.body.hasAttribute('data-toasts')) {
    yield* Effect.flatMap(KeyValueStore.KeyValueStore, (store) =>
      store.set(
        'harness/preferences',
        JSON.stringify({ ...defaultPreferences, inAppNotifications: true }),
      ),
    ).pipe(Effect.provideContext(context))
  }

  const mounted = yield* open.pipe(Effect.provideContext(context))

  if (paired) {
    const image = yield* loadBackgroundImage.pipe(Effect.provideContext(context))

    if (image) {
      mounted.send(AppMessage.ChangedBackgroundImage({ image }))
    }
  }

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
