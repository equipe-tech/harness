import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Stream } from 'effect'
import { Component } from 'effect/ui'
import { BrowserHost } from 'effect/ui/html'

import { appServices } from './app-mount.test-utils.ts'
import { threadDetail } from './app-scene.test-utils.ts'
import { App } from './App.ts'
import {
  live,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
} from './workspace-rpc.test-utils.ts'

const threads = Array.from(
  { length: Number(document.body.dataset.threads ?? 3) },
  (_, index): ThreadDetail =>
    threadDetail({
      id: ThreadId.make(`thread-${index}`),
      title: `Task ${index}`,
      project: '/work/harness',
      projectName: 'harness',
      provider: 'Codex',
      status: 'Idle',
      lastActivityAt: 2000 - index,
    }),
)

const [first] = threads

const requests = workspaceRequests(
  'GetNewChat',
  'GetProviderUsage',
  'GetThreadAlertPreviews',
  'GetThreadDeletion',
  'GetThreadLocation',
  'GetThreadRules',
  'ListProjects',
  'ListSkills',
  'MarkThreadRead',
)

const http = workspaceHttp(requests).pipe(
  Layer.provide(
    requests.toLayer({
      GetNewChat: () =>
        Effect.succeed({
          quotas: {},
          host: 'studio',
          projects: [],
          models: [
            {
              id: 'gpt-6.2-sol',
              name: '6.2 Sol',
              provider: 'Codex' as const,
              thinkingLevels: ['medium'],
              speeds: ['standard'],
            },
          ],
          accounts: [],
          model: 'gpt-6.2-sol',
          thinking: 'medium',
          speed: 'standard',
        }),
      GetProviderUsage: () => Effect.succeed({ accounts: [] }),
      GetThreadAlertPreviews: () => Effect.succeed([]),
      GetThreadDeletion: () => Effect.succeed({ revision: 'one', workers: 0, worktree: null }),
      GetThreadLocation: () => Effect.succeed({ path: '/work/harness', branch: 'main' }),
      GetThreadRules: () =>
        Effect.succeed({ inactivityDays: null, merged: false, coordination: true }),
      ListProjects: () =>
        Effect.succeed([{ path: '/work/empty', name: 'empty-project', shown: '~/empty' }]),
      ListSkills: () => Effect.succeed([]),
      MarkThreadRead: () => Effect.void,
    }),
  ),
)

const protocol = workspaceProtocol(live({ preview: false, threads }), (id) =>
  Stream.fromIterable(threads.filter((thread) => thread.id === id)).pipe(
    Stream.concat(Stream.never),
  ),
)

const root = document.createElement('div')

root.id = 'app'

document.body.append(root)

BrowserHost.mount(
  App.pipe(Component.provide(appServices(http, protocol))),
  { selected: first?.id ?? null },
  root,
).pipe(Layer.launch, Effect.runFork)
