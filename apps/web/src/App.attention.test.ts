import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Head, Subscription } from 'effect/ui'
import { Scene, Story } from 'effect/ui/testing'

import { threadScene } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { AnnounceThread } from './settings/announce-thread.ts'
import { defaultPreferences } from './settings/preferences.ts'
import { CopyButton } from './workspace/components/CopyButton.ts'

const id = ThreadId.make('thread-open')

const summary = (key: string, changes: Partial<ThreadSummary>): ThreadSummary => ({
  id: ThreadId.make(key),
  project: '/work/harness',
  projectName: 'harness',
  title: key,
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: 2000,
  ...changes,
})

const thread: ThreadDetail = {
  ...summary(id, { title: 'Fix the composer', status: 'Done' }),
  sequence: 4,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
}

const workspace: Workspace = {
  preview: false,
  threads: [
    summary(id, { title: thread.title, status: 'Done' }),
    summary('asking', { status: 'Waiting' }),
    summary('broken', { status: 'Failed' }),
    summary('finished', { status: 'Done' }),
    summary('quiet', { status: 'Idle' }),
    summary('running', { status: 'Running' }),
    summary('stored', { status: 'Failed', archivedAt: 1000 }),
    summary('helper', { status: 'Done', coordinator: ThreadId.make('asking') }),
  ],
}

const shown = (listed: Workspace, detail: ThreadDetail) =>
  Story.start(AppNoDeps, { selected: detail.id })
    .loaded('workspace', listed)
    .loaded('thread', detail)

test('counts the coordinators that need the user in the title, apart from the open thread', () => {
  const story = shown(workspace, thread)

  expect(Story.head(story.current)).toEqual([Head.title('(3) Fix the composer - Harness')])
  expect(story.subscriptions).toContain('attention-3')

  story.send(AppMessage.OpenedSettings())

  expect(Story.head(story.current)).toEqual([Head.title('(4) Settings - Harness')])
  expect(story.subscriptions).toContain('attention-4')
})

test('counts the open coordinator while the maximized workers panel covers it', () => {
  const story = shown(workspace, thread)

  story.send(AppMessage.OpenedWorkerOverview())

  const docked = Story.head(story.current)

  story.send(AppMessage.ToggledWorkerPanelSize())

  expect([docked, Story.head(story.current)]).toEqual([
    [Head.title('(3) Fix the composer - Harness')],
    [Head.title('(4) Fix the composer - Harness')],
  ])

  expect(story.subscriptions).toContain('attention-4')
})

test('skips hidden defaults and retires a notification when its thread is completed', () => {
  const done = summary('build', { status: 'Done', alert: { kind: 'Done', sequence: 7 } })
  const key = 'thread:Done:7:build'

  const story = Story.start(AppNoDeps, {
    selected: null,
    initialFocus: false,
    initialPreferences: { ...defaultPreferences, systemNotifications: true },
  })
    .loaded('workspace', { preview: false, threads: [summary('build', { status: 'Running' })] })
    .loaded('recentThread', null)
    .keepPending('thread')
    .send(AppMessage.ObservedThreads())
    .loaded('workspace', { preview: false, threads: [done] })
    .send(AppMessage.ObservedThreads())
    .keepPending(AnnounceThread)
    .loaded('workspace', {
      preview: false,
      threads: [
        { ...done, lifecycle: { state: 'Completed', revision: 'c', at: 1 } },
        summary('later', {
          status: 'Failed',
          lifecycle: { state: 'Snoozed', revision: 's', at: 2 },
        }),
        summary('active', {}),
      ],
    })

  expect(Story.head(story.current)).toEqual([Head.title('active - Harness')])
  expect(story.subscriptions).toContain('attention-0')
  expect(story.subscriptions).toContain(Subscription.keyOf(`retire-${key}`))

  story.resolve(AnnounceThread, done.id)

  expect(story.model.selected).toBeNull()
})

test('watches quotas for system notifications only in a live workspace and stops when disabled', () => {
  const preferences = { ...defaultPreferences, systemNotifications: true }

  const story = Story.start(AppNoDeps, { selected: null, initialPreferences: preferences }).loaded(
    'workspace',
    { ...workspace, preview: true },
  )

  expect(story.subscriptions).not.toContain('quota-alerts')

  story.loaded('workspace', workspace).loaded('thread', thread)

  expect(story.subscriptions).toContain('quota-alerts')

  story.send(AppMessage.ToggledRail()).send(AppMessage.PickedSettingsArea({ area: 'Usage' }))

  expect([story.model.settings, story.model.rail.collapsed]).toEqual(['Usage', false])
  expect(story.subscriptions).toContain('quota-alerts')

  story.send(
    AppMessage.ChangedPreferences({
      preferences: { ...defaultPreferences, completionSound: 'Ping' },
    }),
  )

  expect(story.subscriptions).not.toContain('quota-alerts')
})

const legacyAlerts = () => {
  const story = Story.start(AppNoDeps, {
    selected: null,
    initialFocus: false,
    initialPreferences: { ...defaultPreferences, systemNotifications: true },
  }).keepPending('workspace')

  const observe = (status: ThreadSummary['status']) =>
    story
      .loaded('workspace', { threads: [summary(id, { status })], preview: false })
      .loaded('thread', thread)
      .send(AppMessage.ObservedThreads())

  story.send(AppMessage.OpenedSettings())

  return { story, observe }
}

test('opens a legacy completion inferred from Idle and ignores a closed notification', () => {
  const { story, observe } = legacyAlerts()

  observe('Running')

  observe('Waiting')

  story.resolve(AnnounceThread, null)

  expect([story.model.selected, story.model.settings]).toEqual([null, 'Appearance'])

  observe('Running')

  observe('Idle')

  expect(story.subscriptions).not.toContain(Subscription.keyOf('retire-legacy:Idle:thread-open'))

  story.resolve(AnnounceThread, id)

  expect([story.model.selected, story.model.settings]).toEqual([id, null])
})

test('ignores a muted completion click before the visual alert retires', () => {
  const { story, observe } = legacyAlerts()

  observe('Running')

  observe('Idle')
    .keepPending(AnnounceThread)
    .send(
      AppMessage.ChangedPreferences({
        preferences: { ...defaultPreferences, systemNotifications: true, attentionOnly: true },
      }),
    )
    .resolve(AnnounceThread, id)

  expect([story.model.selected, story.model.settings, story.model.openAlerts]).toEqual([
    null,
    'Appearance',
    [],
  ])
})

test('ignores a clicked notification of a thread that the workspace no longer lists', () => {
  const deleted = ThreadId.make('thread-deleted')

  const story = Story.start(AppNoDeps, {
    selected: id,
    initialFocus: false,
    initialPreferences: { ...defaultPreferences, systemNotifications: true },
  })
    .loaded('workspace', workspace)
    .loaded('thread', thread)
    .send(AppMessage.ObservedThreads())
    .loaded('workspace', {
      preview: false,
      threads: [...workspace.threads, summary(deleted, { status: 'Done' })],
    })
    .send(AppMessage.ObservedThreads())
    .loaded('workspace', workspace)

  story.resolve(AnnounceThread, deleted)

  expect([story.model.selected, story.pending]).toEqual([null, []])
})

test('copies the original prompt and assistant Markdown from their respective messages', () => {
  const prompt = 'Review @src/totals.ts\n' + 'Check the rounding.\n'.repeat(10)
  const text = '## Totals\n\n- The fix is **in** `progress.ts`.\n'

  const scene = threadScene(workspace)({
    ...thread,
    sequence: 0,
    timeline: [
      {
        _tag: 'Message',
        sequence: 2,
        role: 'User',
        text: prompt,
        mentions: [{ start: 7, end: 21, target: { _tag: 'File', path: 'src/totals.ts' } }],
        sentAt: null,
      },
      { _tag: 'Message', sequence: 3, role: 'Assistant', text, sentAt: null },
    ],
  })

  expect(Scene.children(scene.view, CopyButton).map(({ key, props }) => ({ key, props }))).toEqual([
    { key: `copy-${id}-2`, props: { text: prompt, label: 'Copy prompt' } },
    { key: `copy-${id}-3`, props: { text, label: 'Copy message' } },
  ])
})

test('only a focused conversation suppresses a thread alert and its attention count', () => {
  const story = Story.start(AppNoDeps, {
    selected: id,
    initialPreferences: {
      ...defaultPreferences,
      inAppNotifications: true,
      systemNotifications: true,
    },
  })
    .loaded('workspace', {
      preview: false,
      threads: [summary(id, { status: 'Running', alert: null })],
    })
    .loaded('thread', thread)
    .send(AppMessage.ObservedThreads())

  const finish = (sequence: number) =>
    story
      .loaded('workspace', {
        preview: false,
        threads: [summary(id, { status: 'Done', alert: { kind: 'Done', sequence } })],
      })
      .send(AppMessage.ObservedThreads())

  finish(4)

  expect(story.pending).toEqual([])

  story.send(AppMessage.ChangedWindowFocus({ focused: false }))

  expect(story.subscriptions).toContain('attention-1')

  finish(8)

  expect(story.model.openAlerts).toEqual([
    {
      key: 'thread:Done:8:thread-open',
      id: ThreadId.make('thread-open'),
      channel: 'System',
      level: 'Private',
      status: 'Done',
    },
  ])
})

test('a quiet completion still counts as unread and does not replay when alerts resume', () => {
  const notifications = {
    inAppNotifications: true,
    systemNotifications: false,
    attentionOnly: false,
    notificationContent: 'Private',
    completionSound: 'Ping',
  } as const

  const story = Story.start(AppNoDeps, {
    selected: id,
    initialPreferences: { ...defaultPreferences, ...notifications, attentionOnly: true },
  })
    .loaded('workspace', { preview: false, threads: [summary(id, {})] })
    .loaded('thread', { ...thread, status: 'Idle' })
    .send(AppMessage.ObservedThreads())

  const finish = (sequence: number) =>
    story
      .loaded('workspace', {
        preview: false,
        threads: [
          summary(id, {}),
          summary('other', { status: 'Done', alert: { kind: 'Done', sequence } }),
        ],
      })
      .send(AppMessage.ObservedThreads())

  finish(4).expectNone()

  expect(story.subscriptions).toContain('attention-1')

  story
    .subscription('notification-preferences', AppMessage.SyncedNotifications({ notifications }))
    .send(AppMessage.ObservedThreads())
    .expectNone()

  finish(8).keepPending(AnnounceThread)

  expect(story.model.openAlerts).toMatchObject([{ key: 'thread:Done:8:other', channel: 'Toast' }])
})

test.each([
  ['Private', { notificationContent: 'Private' }],
  ['attention only', { attentionOnly: true }],
] as const)('switching to %s interrupts the pending system preview in this tab', (_, changes) => {
  const preferences = {
    ...defaultPreferences,
    systemNotifications: true,
    notificationContent: 'Preview',
  } as const

  const key = 'thread:Done:8:thread-open'

  const story = Story.start(AppNoDeps, {
    selected: id,
    initialFocus: false,
    initialPreferences: preferences,
  })
    .loaded('workspace', {
      preview: false,
      threads: [summary(id, { status: 'Running', alert: null })],
    })
    .loaded('thread', thread)
    .send(AppMessage.ObservedThreads())
    .loaded('workspace', {
      preview: false,
      threads: [summary(id, { status: 'Done', alert: { kind: 'Done', sequence: 8 } })],
    })
    .send(AppMessage.ObservedThreads())
    .keepPending(AnnounceThread)
    .send(AppMessage.ChangedPreferences({ preferences: { ...preferences, ...changes } }))
    .subscription(Subscription.keyOf(`retire-${key}`), AppMessage.DismissedAlert({ key }))

  expect(story.interrupted.map(({ args }) => args)).toMatchObject([
    { key, channel: 'System', content: { level: 'Preview' } },
  ])
})
