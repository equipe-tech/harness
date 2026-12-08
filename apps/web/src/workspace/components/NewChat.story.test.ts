import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import type { NewChat, ProjectCheckout } from '@harness/contracts/workspace-rpc'
import { Story } from 'effect/ui/testing'

import { noModelPreferences } from '../../settings/model-preferences.ts'
import { NewChatMessage } from '../new-chat-state.ts'
import { CreateThread, NewChatEvents, NewChatNoDeps } from './NewChat.ts'

const choices: NewChat = {
  quotas: {},
  host: 'fixture',
  projects: [{ name: 'fixture', path: '/fixture' }],
  models: [
    {
      id: 'sol',
      name: 'Sol',
      provider: 'Codex',
      thinkingLevels: ['low', 'high'],
      speeds: ['standard', 'fast'],
      contextWindow: 500_000,
    },
  ],
  accounts: [],
  model: 'sol',
  thinking: 'low',
  speed: 'standard',
}

const checkout: ProjectCheckout = {
  project: '/fixture',
  current: null,
  branches: [],
  worktrees: [],
}

test('opens the created chat after a model pick while the chat is created', () => {
  const id = ThreadId.make('created')

  const story = Story.start(NewChatNoDeps, {
    project: null,
    live: true,
    models: noModelPreferences,
  })
    .loaded('newChat', choices)
    .loaded('checkout', checkout)

  story.send(NewChatMessage.EditedDraft({ text: 'Hello' }))

  story.send(NewChatMessage.SubmittedDraft({ newInputId: InputId.make('input') }))

  story.expectExact(CreateThread).keepPending(CreateThread)

  story.send(
    NewChatMessage.PickedModelSettings({
      settings: { model: 'sol', thinking: 'high', speed: 'fast' },
    }),
  )

  story.resolve(CreateThread, id)

  story.emitted(NewChatEvents.Created({ id }))

  expect(story.model).toMatchObject({ sending: false, settings: null })
})

test('creates the chat at the saved Fast speed when the server default is Standard', () => {
  const story = Story.start(NewChatNoDeps, {
    project: null,
    live: true,
    models: { picker: null, default: { model: 'sol', thinking: 'low', speed: 'fast' } },
  })
    .loaded('newChat', choices)
    .loaded('checkout', checkout)

  story.send(NewChatMessage.EditedDraft({ text: 'Hello' }))

  story.send(NewChatMessage.SubmittedDraft({ newInputId: InputId.make('input') }))

  story.expectExact(CreateThread)

  expect(story.pending.map(({ command }) => command.args)).toMatchObject([
    { model: 'sol', thinking: 'low', speed: 'fast' },
  ])
})
