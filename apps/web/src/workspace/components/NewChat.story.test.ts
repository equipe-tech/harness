import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { NewChat, ProjectCheckout } from '@harness/contracts/workspace-rpc'
import { Story } from 'effect/ui/testing'

import { imageAttachment } from '../../../../../packages/agent-loop/src/attachment.fixture.ts'
import { noModelPreferences } from '../../settings/model-preferences.ts'
import { ImageKey } from '../attachment-draft.ts'
import { NewChatMessage } from '../new-chat-state.ts'
import { UploadImage } from './Composer.ts'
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

test('waits for the last upload after another fails and creates the chat with the uploaded image', () => {
  const failed = new File(['failed'], 'failed.png', { type: 'image/png' })
  const kept = new File(['kept'], 'kept.png', { type: 'image/png' })

  const story = Story.start(NewChatNoDeps, {
    project: null,
    live: true,
    models: noModelPreferences,
  })
    .loaded('newChat', choices)
    .loaded('checkout', checkout)

  story.send(NewChatMessage.EditedDraft({ text: 'Hello' }))

  story.send(
    NewChatMessage.AddedImages({
      images: [
        { key: ImageKey.make('failed'), file: failed },
        { key: ImageKey.make('kept'), file: kept },
      ],
    }),
  )

  story
    .expectExact(UploadImage, UploadImage)
    .fail(UploadImage, new WorkspaceError({ reason: 'Unavailable' }))
    .keepPending(UploadImage)

  story.send(NewChatMessage.SubmittedDraft({ newInputId: InputId.make('blocked') }))

  story.expectExact(UploadImage).resolve(UploadImage, imageAttachment)

  story.send(NewChatMessage.SubmittedDraft({ newInputId: InputId.make('input') }))

  story.expectExact(CreateThread)

  expect(story.pending.map(({ command }) => command.args)).toMatchObject([
    { attachmentIds: [imageAttachment.id] },
  ])
})
