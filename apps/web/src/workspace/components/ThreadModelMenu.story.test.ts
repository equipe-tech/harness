import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { ThreadSettingsError } from '@harness/contracts/thread-settings'
import type { NewChat, ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { Component, Query } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { GetThread } from '../../queries/GetThread.ts'
import { WatchWorkspace } from '../../queries/WatchWorkspace.ts'
import {
  ChangeThreadSettings,
  ThreadModelMenuEvents,
  ThreadModelMenuMessage,
  ThreadModelMenuNoDeps,
} from './ThreadModelMenu.ts'

const id = ThreadId.make('thread-model')

const choices: NewChat = {
  quotas: {},
  host: 'fixture',
  projects: [],
  models: [
    {
      id: 'sol',
      name: 'Sol',
      provider: 'Codex',
      thinkingLevels: ['low', 'high'],
      speeds: ['standard', 'fast', 'ultrafast'],
      contextWindow: 500_000,
    },
    {
      id: 'astra',
      name: 'Astra',
      provider: 'Codex',
      thinkingLevels: ['low', 'high'],
      speeds: ['standard', 'fast'],
      contextWindow: 272_000,
    },
    {
      id: 'opus',
      name: 'Opus',
      provider: 'Claude',
      thinkingLevels: ['low', 'high'],
      speeds: ['standard'],
      imageInput: true,
      contextWindow: 1_000_000,
    },
    {
      id: 'sonnet',
      name: 'Sonnet',
      provider: 'Claude',
      thinkingLevels: ['low', 'high'],
      speeds: ['standard'],
      contextWindow: 1_000_000,
    },
  ],
  accounts: [
    { provider: 'Codex', id: 'work', label: 'work@example.com' },
    { provider: 'Codex', id: 'personal', label: 'personal@example.com' },
    { provider: 'Claude', id: 'claude-work', label: 'work@example.com' },
  ],
  model: 'sol',
  thinking: 'low',
  speed: 'standard',
}

const props = {
  id,
  provider: 'Codex' as const,
  model: 'sol',
  thinking: 'high',
  speed: 'ultrafast',
  editable: true,
  open: false,
  picker: null,
}

const summary = {
  id,
  project: '/fixture',
  projectName: 'fixture',
  title: 'Fixture',
  provider: 'Codex' as const,
  status: 'Idle' as const,
  lastActivityAt: null,
}

const thread: ThreadDetail = {
  ...summary,
  timeline: [],
  sequence: 0,
  runStartedAt: null,
  model: 'sol',
  imageInput: false,
  thinking: 'high',
  speed: 'ultrafast',
}

const workspace: Workspace = { preview: false, threads: [summary] }

const saved = ThreadModelMenuEvents.ChangedSave({ saving: false, failure: null })

const saving = ThreadModelMenuEvents.ChangedSave({ saving: true, failure: null })

const pick = (settings: {
  model: string
  thinking: string
  speed: string
  account?: string | null
}) => ThreadModelMenuMessage.PickedModelSettings({ settings })

const start = (
  initial: Omit<typeof props, 'provider'> & {
    readonly provider: ThreadDetail['provider']
    readonly account?: string
  },
) => Story.start(ThreadModelMenuNoDeps, initial).emitted(saved).loaded('choices', choices)

test('shows a picked model on the thread and its sidebar row while the change is saved', () => {
  const story = start(props)

  story.send(
    ThreadModelMenuMessage.PickedModelSettings({
      settings: { model: 'opus', thinking: 'high', speed: 'ultrafast' },
    }),
  )

  expect(story.pending.map(({ command: { mode, groupKey } }) => ({ mode, groupKey }))).toEqual([
    { mode: 'queue', groupKey: JSON.stringify({ id }) },
  ])

  const optimistic = story.pending.flatMap(({ command }) => command.optimistic)

  const live = { id, preview: false, generation: 2 }

  expect(Query.applyPatches(optimistic, GetThread, live, thread)).toEqual({
    ...thread,
    provider: 'Claude',
    imageInput: true,
    model: 'opus',
    thinking: 'high',
    speed: 'standard',
  })

  expect(Query.applyPatches(optimistic, GetThread, { id, preview: true }, thread)).toEqual(thread)

  const other = { ...live, id: ThreadId.make('other') }

  expect(Query.applyPatches(optimistic, GetThread, other, thread)).toEqual(thread)

  expect(Query.applyPatches(optimistic, WatchWorkspace, {}, workspace).threads).toEqual([
    { ...summary, provider: 'Claude' },
  ])
})

test('keeps the thread quota only while the pick stays on its provider and account', () => {
  const quota = { window: 'seven_day', observedAt: 1, resetsAt: 2, usedPercent: 61 }
  const metered: ThreadDetail = { ...thread, account: 'work', meters: { context: 38, quota } }

  const metersAfter = (settings: Parameters<typeof pick>[0]) => {
    const story = start({ ...props, account: 'work' })

    story.send(pick(settings))

    return Query.applyPatches(
      story.pending.flatMap(({ command }) => command.optimistic),
      GetThread,
      { id, preview: false },
      metered,
    ).meters
  }

  const settings = { thinking: 'high', speed: 'standard', account: 'work' }

  expect(metersAfter({ ...settings, model: 'astra' })).toEqual({ context: 38, quota })
  expect(metersAfter({ ...settings, model: 'opus' })).toEqual({ context: 38 })
  expect(metersAfter({ ...settings, model: 'sol', account: 'personal' })).toEqual({ context: 38 })
})

test('drops the thread quota when the pick changes the Claude model family', () => {
  const account = 'claude-work'
  const settings = { model: 'sonnet', thinking: 'high', speed: 'standard', account }

  for (const window of ['seven_day', 'seven_day_opus']) {
    const quota = { window, observedAt: 1, resetsAt: 2, usedPercent: 40 }
    const claude = { ...thread, provider: 'Claude' as const, model: 'opus', account }
    const story = start({ ...props, provider: 'Claude', model: 'opus', account })

    story.send(pick(settings))

    const changed = Query.applyPatches(
      story.pending.flatMap(({ command }) => command.optimistic),
      GetThread,
      { id, preview: false },
      { ...claude, meters: { context: 38, quota } },
    )

    expect(changed).toMatchObject({ model: 'sonnet', account })
    expect(changed.meters).toEqual({ context: 38 })
  }
})

test('reports the failure of the latest pick only, until its save ends', () => {
  const story = start(props)

  story.send(pick({ model: 'astra', thinking: 'high', speed: 'fast' })).emitted(saving)

  story.send(pick({ model: 'opus', thinking: 'high', speed: 'standard' })).emitted(saving)

  story
    .fail(ChangeThreadSettings, new ThreadSettingsError({ reason: 'InvalidModel' }))
    .emitted(saving)

  story.resolve(ChangeThreadSettings, Component.noop).emitted(saved)

  story.send(pick({ model: 'sol', thinking: 'low', speed: 'standard' })).emitted(saving)

  story
    .fail(ChangeThreadSettings, new ThreadSettingsError({ reason: 'OpenRun' }))
    .emitted(ThreadModelMenuEvents.ChangedSave({ saving: false, failure: 'OpenRun' }))
})

test('saves a picked account and clears it when the model moves to another provider', () => {
  const story = start({ ...props, account: 'work' })

  story.send(pick({ model: 'sol', thinking: 'high', speed: 'ultrafast', account: 'personal' }))

  story.emitted(saving)

  story.send(pick({ model: 'opus', thinking: 'high', speed: 'standard', account: 'work' }))

  story.emitted(saving)

  expect(story.pending.map(({ command }) => command.args)).toEqual([
    {
      id,
      provider: 'Codex',
      imageInput: false,
      model: 'sol',
      thinking: 'high',
      speed: 'ultrafast',
      account: 'personal',
      changed: ['account'],
    },
    {
      id,
      provider: 'Claude',
      imageInput: true,
      model: 'opus',
      thinking: 'high',
      speed: 'standard',
      account: null,
      changed: ['model', 'speed', 'account'],
    },
  ])
})

test('keeps a saved account that discovery omits when the pick changes another setting', () => {
  const story = start({ ...props, account: 'removed' })

  story.send(pick({ model: 'sol', thinking: 'low', speed: 'ultrafast', account: null }))

  story.emitted(saving)

  expect(story.pending.map(({ command }) => command.args)).toEqual([
    expect.objectContaining({ thinking: 'low', changed: ['thinking'] }),
  ])

  const optimistic = story.pending.flatMap(({ command }) => command.optimistic)

  expect(
    Query.applyPatches(
      optimistic,
      GetThread,
      { id, preview: false },
      {
        ...thread,
        account: 'removed',
      },
    ),
  ).toMatchObject({ account: 'removed', thinking: 'low' })
})

test('saves the thinking change required by the new account and ignores a stale account pick', () => {
  const story = start({ ...props, open: true, account: 'work' }).loaded('usage', {
    accounts: [
      {
        provider: 'Codex',
        id: 'personal',
        label: 'Personal',
        windows: [],
        health: {
          status: 'Ready',
          checkedAt: 10,
          models: [{ id: 'sol', thinkingLevels: ['low'] }],
        },
      },
    ],
  })

  const settings = { model: 'sol', thinking: 'high', speed: 'ultrafast', account: 'personal' }

  story.send(pick(settings)).emitted(saving)

  expect(story.pending.map(({ command }) => command.args)).toMatchObject([
    { account: 'personal', thinking: 'low', changed: ['thinking', 'account'] },
  ])

  story
    .resolve(ChangeThreadSettings, Component.noop)
    .emitted(saved)
    .loaded('choices', { ...choices, accounts: choices.accounts.slice(0, 1) })
    .send(pick(settings))

  expect(story.pending).toEqual([])
})

test('sends no change while the thread has an open run', () => {
  const story = start({ ...props, editable: false })

  story.send(
    ThreadModelMenuMessage.PickedModelSettings({
      settings: { model: 'astra', thinking: 'low', speed: 'standard' },
    }),
  )

  expect(story.pending).toEqual([])
})
