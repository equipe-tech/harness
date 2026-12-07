import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { ThreadSettingsError } from '@harness/contracts/workspace-rpc'
import type { NewChat, ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { Query } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { GetThread } from '../../queries/GetThread.ts'
import { WatchWorkspace } from '../../queries/WatchWorkspace.ts'
import {
  ChangeThreadSettings,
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

test('shows a picked model on the thread and its sidebar row while the change is saved', () => {
  const story = Story.start(ThreadModelMenuNoDeps, props).loaded('choices', choices)

  story.send(
    ThreadModelMenuMessage.PickedModelSettings({
      settings: { model: 'opus', thinking: 'high', speed: 'ultrafast' },
    }),
  )

  expect(story.pending.map(({ command: { mode, groupKey } }) => ({ mode, groupKey }))).toEqual([
    { mode: 'queue', groupKey: JSON.stringify({ id }) },
  ])

  const optimistic = story.pending.flatMap(({ command }) => command.optimistic)

  expect(Query.applyPatches(optimistic, GetThread, { id, preview: false }, thread)).toEqual({
    ...thread,
    provider: 'Claude',
    imageInput: true,
    model: 'opus',
    thinking: 'high',
    speed: 'standard',
  })

  expect(Query.applyPatches(optimistic, WatchWorkspace, {}, workspace).threads).toEqual([
    { ...summary, provider: 'Claude' },
  ])
})

test('saves only the thread settings that the pick changes', () => {
  const story = Story.start(ThreadModelMenuNoDeps, props).loaded('choices', choices)

  story.send(
    ThreadModelMenuMessage.PickedModelSettings({
      settings: { model: 'astra', thinking: 'high', speed: 'ultrafast' },
    }),
  )

  story.expectExact(ChangeThreadSettings)

  expect(story.pending.map(({ command }) => command.args)).toEqual([
    {
      id,
      provider: 'Codex',
      imageInput: false,
      model: 'astra',
      thinking: 'high',
      speed: 'fast',
      changed: ['model', 'speed'],
    },
  ])

  story.fail(ChangeThreadSettings, new ThreadSettingsError({ reason: 'OpenRun' }))

  expect(story.model).toMatchObject({ failure: 'OpenRun' })
})

test('sends no change while the thread has an open run', () => {
  const story = Story.start(ThreadModelMenuNoDeps, { ...props, editable: false }).loaded(
    'choices',
    choices,
  )

  story.send(
    ThreadModelMenuMessage.PickedModelSettings({
      settings: { model: 'astra', thinking: 'low', speed: 'standard' },
    }),
  )

  expect(story.pending).toEqual([])
})
