import { ThreadId } from '@harness/contracts/ids'
import type {
  ChangeScheduledMessage,
  ScheduledMessage,
  ScheduleMessage,
} from '@harness/contracts/scheduled-message'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Component } from 'effect/ui'

import { App } from './App.ts'
import {
  live,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
} from './workspace-rpc.test-utils.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { workspaceWatches } from './workspace/services/WorkspaceClient.ts'

export const threadId = ThreadId.make('release')
export const savedId = '3f2c1d60-5c7e-4c7b-8d1e-0c9f4b1a2d11'

const thread: ThreadDetail = {
  id: threadId,
  title: 'Release checks',
  project: '/work/harness',
  projectName: 'harness',
  provider: 'Codex',
  host: 'workstation',
  branch: 'next',
  lastActivityAt: 1000,
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
  sequence: 2,
  runStartedAt: null,
  status: 'Idle',
  timeline: [
    { _tag: 'Message', sequence: 1, role: 'User', text: 'Check the release.', sentAt: null },
    {
      _tag: 'Message',
      sequence: 2,
      role: 'Assistant',
      text: 'The build, the types and the tests pass.',
      sentAt: null,
    },
  ],
}

export const morningCheck: ScheduledMessage = {
  id: savedId,
  thread: threadId,
  text: 'Check the open pull requests and list what blocks the release.',
  mentions: [],
  schedule: { _tag: 'Daily', time: '09:00', weekdays: [1, 2, 3, 4, 5] },
  enabled: true,
  nextAt: Date.UTC(2099, 0, 5, 9),
  waiting: null,
  last: null,
}

const requests = workspaceRequests(
  'GetThreadAlertPreviews',
  'GetThreadRules',
  'GetProviderUsage',
  'GetNewChat',
  'ListSkills',
  'MarkThreadRead',
  'ListScheduledMessages',
  'ScheduleMessage',
  'ChangeScheduledMessage',
)

type Sent = ScheduleMessage | ChangeScheduledMessage

const applied = (message: ScheduledMessage, { id, change }: ChangeScheduledMessage) => {
  if (message.id !== id) {
    return [message]
  }

  switch (change._tag) {
    case 'Remove':
      return []
    case 'SetEnabled':
      return [
        { ...message, enabled: change.enabled, nextAt: change.enabled ? message.nextAt : null },
      ]
    case 'SendNow':
      return [{ ...message, waiting: { since: 1, on: 'Running' as const } }]
    case 'Edit':
      return [{ ...message, ...change.content, ...(change.schedule && change) }]
  }
}

export const schedulesApp = (
  initial: ReadonlyArray<ScheduledMessage>,
  refusal?: WorkspaceError['reason'],
) => {
  const sent: Array<Sent> = []
  let messages = initial
  const list = () => ({ zone: 'UTC', messages })

  const http = workspaceHttp(requests).pipe(
    Layer.provide(
      requests.toLayer({
        GetThreadAlertPreviews: () => Effect.succeed([]),
        GetThreadRules: () =>
          Effect.succeed({ inactivityDays: null, merged: false, coordination: true }),
        GetProviderUsage: () => Effect.succeed({ accounts: [] }),
        GetNewChat: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
        ListSkills: () => Effect.succeed([]),
        MarkThreadRead: () => Effect.void,
        ListScheduledMessages: () => Effect.sync(list),
        ScheduleMessage: (request) =>
          Effect.suspend(() => {
            sent.push(request)

            if (refusal) {
              return Effect.fail(new WorkspaceError({ reason: refusal }))
            }

            messages = [
              {
                ...request,
                enabled: true,
                nextAt:
                  request.schedule._tag === 'Once' ? request.schedule.at : morningCheck.nextAt,
                waiting: null,
                last: null,
              },
              ...messages,
            ]

            return Effect.succeed(list())
          }),
        ChangeScheduledMessage: (request) =>
          Effect.sync(() => {
            sent.push(request)

            messages = messages.flatMap((message) => applied(message, request))

            return list()
          }),
      }),
    ),
  )

  const watches = workspaceWatches(
    workspaceProtocol(live({ preview: false, threads: [thread] }), () =>
      Stream.concat(Stream.succeed(thread), Stream.never),
    ),
    { token: () => undefined, lock: () => undefined },
  )

  const app = App.pipe(
    Component.provide(
      Layer.mergeAll(
        http,
        watches,
        RememberThread.toLayer(() => Effect.void),
        KeyValueStore.layerMemory,
      ),
    ),
  )

  return { app, sent }
}
