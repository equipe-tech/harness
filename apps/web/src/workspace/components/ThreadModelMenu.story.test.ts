import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { ThreadSettingsError } from '@harness/contracts/workspace-rpc'
import type { NewChat } from '@harness/contracts/workspace-rpc'
import { Story } from 'effect/ui/testing'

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

test('saves the thread settings that the picked model supports', () => {
  const story = Story.start(ThreadModelMenuNoDeps, props).loaded('choices', choices)

  story.send(
    ThreadModelMenuMessage.PickedModelSettings({
      settings: { model: 'astra', thinking: 'high', speed: 'ultrafast' },
    }),
  )

  story.expectExact(ChangeThreadSettings)

  expect(story.pending.at(-1)?.command.args).toEqual({
    id,
    model: 'astra',
    thinking: 'high',
    speed: 'fast',
  })

  story.fail(ChangeThreadSettings, new ThreadSettingsError({ reason: 'OpenRun' }))

  expect(story.model).toMatchObject({ pending: null, failure: 'OpenRun' })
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
