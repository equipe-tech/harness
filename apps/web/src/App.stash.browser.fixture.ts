import { ThreadId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Component } from 'effect/ui'
import { BrowserHost } from 'effect/ui/html'

import { App } from './App.ts'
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
const at = Date.UTC(2026, 0, 5, 12)

const requests = workspaceRequests(
  'GetNewChat',
  'GetProjectCheckout',
  'GetProviderUsage',
  'GetThreadRules',
  'ListSkills',
  'MarkThreadRead',
  'UploadAttachment',
)

const writing: ThreadDetail = {
  ...settings,
  id: ThreadId.make('writing'),
  title: 'Audit money rounding',
  project,
  projectName: 'harness',
  provider: 'Codex',
  imageInput: true,
  status: 'Idle',
  lastActivityAt: at,
  sequence: 2,
  runStartedAt: null,
  timeline: [
    { _tag: 'Message', sequence: 1, role: 'User', text: 'Audit the rounding.', sentAt: at },
    {
      _tag: 'Message',
      sequence: 2,
      role: 'Assistant',
      text: 'Totals round half to even.',
      sentAt: at,
    },
  ],
}

const side: ThreadDetail = {
  ...writing,
  id: ThreadId.make('side'),
  title: 'Why half to even?',
  coordinator: writing.id,
  sideChat: { access: 'ReadOnly' },
}

const threads = [writing, side]

const client = workspaceHttp(requests).pipe(
  Layer.provide(
    requests.toLayer({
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
              imageInput: true,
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
      UploadAttachment: ({ name, bytes }) =>
        Effect.succeed({
          id: AttachmentId.make('a'.repeat(64)),
          name,
          mediaType: 'image/png' as const,
          size: bytes.length,
          sha256: 'a'.repeat(64),
        }),
    }),
  ),
)

const root = document.createElement('div')

root.id = 'app'

document.body.append(root)

BrowserHost.mountEffect(
  App.pipe(
    Component.provide(
      Layer.mergeAll(
        client,
        workspaceWatches(
          workspaceProtocol(live({ threads, preview: false }), (id) =>
            live(threads.find((thread) => thread.id === id) ?? writing),
          ),
          { token: () => undefined, lock: () => undefined },
        ),
        RememberThread.toLayer(() => Effect.void),
        KeyValueStore.layerStorage(() => localStorage),
      ),
    ),
  ),
  { selected: writing.id, initialPreferences: defaultPreferences },
  root,
).pipe(Effect.andThen(Effect.never), Effect.scoped, Effect.runFork)
