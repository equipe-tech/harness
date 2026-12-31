import type { AppointCaptain } from '@harness/contracts/captain'
import { RunId, ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError, ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import type { Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { namedImage } from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { App } from './App.ts'
import { button } from './button-locator.fixture.ts'
import {
  live,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
} from './workspace-rpc.test-utils.ts'
import type { MessageDraft } from './workspace/message-draft.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { loadNewChatDraft } from './workspace/saved-drafts.ts'
import { workspaceWatches } from './workspace/services/WorkspaceClient.ts'

const settings = { model: 'gpt-6.2-sol', thinking: 'medium', speed: 'standard' }

export const thread: ThreadDetail = {
  ...settings,
  id: ThreadId.make('thread'),
  title: 'Fix the parser',
  project: '/work/harness',
  projectName: 'harness',
  provider: 'Codex',
  status: 'Done',
  lastActivityAt: null,
  sequence: 1,
  runStartedAt: null,
  timeline: [
    { _tag: 'Message', sequence: 1, role: 'Assistant', text: 'The parser works.', sentAt: null },
  ],
}

export const captain: ThreadDetail = {
  ...thread,
  id: ThreadId.make('captain'),
  title: 'Plan the release',
  captain: 'Appointed',
  timeline: [
    { _tag: 'Message', sequence: 1, role: 'Assistant', text: 'The plan is ready.', sentAt: null },
  ],
}

export const chart = namedImage('chart.png', 'a')
export const shot = namedImage('shot.png', 'b')
export const picture = (name: string) => new File([name], name, { type: 'image/png' })

const requests = workspaceRequests(
  'AppointCaptain',
  'CreateThreadInGroup',
  'GetCaptainWork',
  'GetNewChat',
  'GetProjectCheckout',
  'GetProviderUsage',
  'GetThread',
  'GetThreadRules',
  'MarkThreadRead',
  'UploadAttachment',
)

type Appoint = (request: AppointCaptain) => Effect.Effect<ThreadId, WorkspaceError>

export const openApp = Effect.fnUntraced(function* (
  workspace: Stream.Stream<Workspace>,
  appoint: Appoint,
) {
  const store = Layer.succeed(KeyValueStore.KeyValueStore, yield* KeyValueStore.KeyValueStore)

  const client = workspaceHttp(requests).pipe(
    Layer.provide(
      requests.toLayer({
        AppointCaptain: appoint,
        CreateThreadInGroup: () => Effect.never,
        GetCaptainWork: ({ id }) =>
          Effect.succeed(
            id === captain.id
              ? [{ _tag: 'Run' as const, runId: RunId.make('run'), state: 'Running' as const }]
              : [],
          ),
        GetNewChat: () =>
          Effect.succeed({
            ...settings,
            host: 'fixture',
            projects: [{ path: thread.project, name: thread.projectName }],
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
        GetProjectCheckout: ({ project }) =>
          Effect.succeed({ project, current: 'main', branches: ['main'], worktrees: [] }),
        GetProviderUsage: () => Effect.succeed({ accounts: [] }),
        GetThread: () => Effect.succeed(thread),
        GetThreadRules: () =>
          Effect.succeed({ inactivityDays: null, merged: false, coordination: true }),
        MarkThreadRead: () => Effect.void,
        UploadAttachment: ({ name }) => Effect.succeed(name === shot.name ? shot : chart),
      }),
    ),
  )

  const watches = workspaceWatches(
    workspaceProtocol(workspace, (id) => live(id === captain.id ? captain : thread)),
    { token: () => undefined, lock: () => undefined },
  )

  const services = [client, watches, RememberThread.toLayer(() => Effect.void), store] as const

  return yield* HtmlPlay.make(App.pipe(Component.provide(Layer.mergeAll(...services))), {
    selected: thread.id,
    initialNewChatDraft: yield* loadNewChatDraft,
  })
})

export const edited = (message: MessageDraft) => ({ _tag: 'Edited', message, caret: null }) as const

export const transcript = HtmlLocator.role('region', { name: 'Conversation timeline' })
export const send = button('Send message')

export const images = Locator.inside(
  HtmlLocator.role('list', { name: 'Attachments' }),
  HtmlLocator.role('listitem'),
)
