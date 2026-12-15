import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { NewChat, ProjectCheckout } from '@harness/contracts/workspace-rpc'
import { Story } from 'effect/ui/testing'

import { imageAttachment } from '../../../../../packages/agent-loop/src/attachment.fixture.ts'
import { noModelPreferences } from '../../settings/model-preferences.ts'
import { ImageKey } from '../attachment-draft.ts'
import { ChipTarget } from '../message-draft.ts'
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
    skillsInSlashMenu: true,
    models: noModelPreferences,
  })
    .loaded('newChat', choices)
    .loaded('checkout', checkout)

  story.send(NewChatMessage.EditedDraft({ message: { text: 'Hello', mentions: [] }, caret: null }))

  story.send(NewChatMessage.SubmittedDraft({ newInputId: InputId.make('input') }))

  story
    .emitted(NewChatEvents.Submitted({ inputId: InputId.make('input') }))
    .expectExact(CreateThread)
    .keepPending(CreateThread)

  story.send(
    NewChatMessage.PickedModelSettings({
      settings: { model: 'sol', thinking: 'high', speed: 'fast' },
    }),
  )

  story.resolve(CreateThread, id)

  story.emitted(
    NewChatEvents.Created({ id, pending: { inputId: InputId.make('input'), text: 'Hello' } }),
  )

  expect(story.model).toMatchObject({ sending: false, settings: null })
})

test('creates the chat at the saved Fast speed when the server default is Standard', () => {
  const story = Story.start(NewChatNoDeps, {
    project: null,
    live: true,
    skillsInSlashMenu: true,
    models: { picker: null, default: { model: 'sol', thinking: 'low', speed: 'fast' } },
  })
    .loaded('newChat', choices)
    .loaded('checkout', checkout)

  story.send(NewChatMessage.EditedDraft({ message: { text: 'Hello', mentions: [] }, caret: null }))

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
    skillsInSlashMenu: true,
    models: noModelPreferences,
  })
    .loaded('newChat', choices)
    .loaded('checkout', checkout)

  story.send(NewChatMessage.EditedDraft({ message: { text: 'Hello', mentions: [] }, caret: null }))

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

test('creates the chat from an image without text', () => {
  const image = new File(['image'], 'chart.png', { type: 'image/png' })

  const story = Story.start(NewChatNoDeps, {
    project: null,
    live: true,
    skillsInSlashMenu: true,
    models: noModelPreferences,
  })
    .loaded('newChat', choices)
    .loaded('checkout', checkout)

  story.send(NewChatMessage.SubmittedDraft({ newInputId: InputId.make('empty') }))

  story.expectNone()

  story.send(NewChatMessage.AddedImages({ images: [{ key: ImageKey.make('chart'), file: image }] }))

  story.expectExact(UploadImage).resolve(UploadImage, imageAttachment)

  story.send(NewChatMessage.SubmittedDraft({ newInputId: InputId.make('input') }))

  story.expectExact(CreateThread)

  expect(story.pending.map(({ command }) => command.args)).toMatchObject([
    { inputId: 'input', text: '', attachmentIds: [imageAttachment.id] },
  ])
})

test('creates the chat with an image chip as a mention of its attachment', () => {
  const image = new File(['image'], imageAttachment.name, { type: 'image/png' })
  const target = ChipTarget.Image({ key: ImageKey.make('dropped'), file: image })

  const story = Story.start(NewChatNoDeps, {
    project: null,
    live: true,
    skillsInSlashMenu: true,
    models: noModelPreferences,
  })
    .loaded('newChat', choices)
    .loaded('checkout', checkout)

  story.send(
    NewChatMessage.EditedDraft({
      message: {
        text: `${imageAttachment.name} `,
        mentions: [{ start: 0, end: imageAttachment.name.length, target }],
      },
      caret: null,
    }),
  )

  story.expectExact(UploadImage).resolve(UploadImage, imageAttachment)

  story.send(NewChatMessage.SubmittedDraft({ newInputId: InputId.make('input') }))

  story.expectExact(CreateThread)

  expect(story.pending.map(({ command }) => command.args)).toMatchObject([
    {
      text: `${imageAttachment.name} `,
      attachmentIds: [imageAttachment.id],
      mentions: [
        {
          start: 0,
          end: imageAttachment.name.length,
          target: { _tag: 'Image', attachmentId: imageAttachment.id },
        },
      ],
    },
  ])
})

const startedChat = (loaded: ProjectCheckout) =>
  Story.start(NewChatNoDeps, {
    project: null,
    live: true,
    skillsInSlashMenu: true,
    models: noModelPreferences,
  })
    .loaded('newChat', choices)
    .loaded('checkout', loaded)

const failedCreate = (
  story: ReturnType<typeof startedChat>,
  newInputId: string,
  expectedInputId = newInputId,
) => {
  story.send(NewChatMessage.SubmittedDraft({ newInputId: InputId.make(newInputId) }))

  story.expectExact(CreateThread)

  const args = story.pending.at(-1)?.command.args

  const inputId = InputId.make(expectedInputId)

  story
    .emitted(NewChatEvents.Submitted({ inputId }))
    .fail(CreateThread, new WorkspaceError({ reason: 'Unavailable' }))
    .emitted(NewChatEvents.FailedSubmission({ inputId }))

  return args
}

const lateCapabilities = () => {
  const work = { provider: 'Codex', id: 'work', label: 'Work' } as const
  const personal = { provider: 'Codex', id: 'personal', label: 'Personal' } as const

  return startedChat(checkout)
    .loaded('newChat', { ...choices, accounts: [work, personal] })
    .send(NewChatMessage.EditedDraft({ message: { text: 'Hello', mentions: [] }, caret: null }))
    .send(NewChatMessage.RequestedOpenMenu({ menu: 'Model' }))
    .keepPending('usage')
    .send(
      NewChatMessage.PickedModelSettings({
        settings: { model: 'sol', account: 'personal', thinking: 'high', speed: 'fast' },
      }),
    )
    .loaded('usage', {
      accounts: [
        {
          ...personal,
          windows: [],
          health: {
            status: 'Ready',
            checkedAt: 10,
            models: [{ id: 'sol', thinkingLevels: ['experimental', 'low'] }],
          },
        },
      ],
    })
}

test('dismisses the picker without replacing the draft with a late account suggestion', () => {
  const story = lateCapabilities().send(NewChatMessage.RequestedCloseMenu({ menu: 'Model' }))

  expect(story.model.settings).toMatchObject({ thinking: 'high' })

  expect(failedCreate(story, 'input')).toMatchObject({
    model: 'sol',
    account: 'personal',
    thinking: 'high',
    speed: 'fast',
  })
})

test('submits the explicit thinking level while conflicting usage is still attached', () => {
  const story = lateCapabilities()

  expect(failedCreate(story, 'input')).toMatchObject({ thinking: 'high', account: 'personal' })
})

test('keeps the conflicting level on a speed change until a replacement is picked', () => {
  const story = lateCapabilities()
  const settings = { model: 'sol', account: 'personal', thinking: 'high', speed: 'standard' }

  story.send(NewChatMessage.PickedModelSettings({ settings }))

  expect(story.model.settings).toEqual(settings)

  story.send(NewChatMessage.PickedModelSettings({ settings: { ...settings, thinking: 'low' } }))

  expect(failedCreate(story, 'input')).toMatchObject({ thinking: 'low', speed: 'standard' })
})

test('rejects a folder pick after the path changes while the next list is pending', () => {
  const story = startedChat(checkout)
    .send(NewChatMessage.RequestedOpenMenu({ menu: 'Project' }))
    .send(NewChatMessage.EditedMenuSearch({ menu: 'Project', text: '/code/' }))
    .loaded('folders', [
      { path: '/code/old', name: 'old', git: true, branch: 'main', added: false },
    ])
    .send(NewChatMessage.EditedMenuSearch({ menu: 'Project', text: '/code/new' }))
    .keepPending('folders')
    .send(NewChatMessage.PickedProject({ value: 'folder:/code/old' }))

  story.expectNone()

  expect(story.model).toMatchObject({ open: 'Project', search: '/code/new', project: null })
})

const typedCommand = (text: string) =>
  NewChatMessage.EditedDraft({
    message: { text, mentions: [] },
    caret: { start: text.length, end: text.length },
  })

test('ignores an outdated command selection after the last character changed the query', () => {
  const story = startedChat(checkout)
    .send(typedCommand('/mo'))
    .loaded('skills', [])
    .send(typedCommand('/mox'))
    .send(NewChatMessage.RanCommand({ name: 'model' }))

  expect(story.model).toMatchObject({ message: { text: '/mox' }, open: null })
})

test('creates the chat with the exact text and a fresh input ID when only its spaces change', () => {
  const story = startedChat(checkout)

  story.send(NewChatMessage.EditedDraft({ message: { text: 'Hello', mentions: [] }, caret: null }))

  const sent = failedCreate(story, 'first')

  story.send(
    NewChatMessage.EditedDraft({ message: { text: '  Hello\n', mentions: [] }, caret: null }),
  )

  const padded = failedCreate(story, 'second')

  expect([sent, padded]).toMatchObject([
    { inputId: 'first', text: 'Hello' },
    { inputId: 'second', text: '  Hello\n' },
  ])
})

test('creates the chat with a fresh input ID after the project changes', () => {
  const story = startedChat(checkout)

  story.send(NewChatMessage.EditedDraft({ message: { text: 'Hello', mentions: [] }, caret: null }))

  const sent = failedCreate(story, 'first')
  const retried = failedCreate(story, 'second', 'first')

  story
    .send(NewChatMessage.AddedProject({ project: { name: 'other', path: '/other' } }))
    .loaded('checkout', { ...checkout, project: '/other' })

  const moved = failedCreate(story, 'third')

  expect([sent, retried, moved]).toMatchObject([
    { inputId: 'first', project: '/fixture' },
    { inputId: 'first', project: '/fixture' },
    { inputId: 'third', project: '/other' },
  ])
})

test('turns file chips into plain text when the project or the checkout changes', () => {
  const label = '@src/schema.sql'
  const text = `Check ${label}`

  const chipped = {
    text,
    mentions: [
      { start: 6, end: 6 + label.length, target: ChipTarget.File({ path: 'src/schema.sql' }) },
    ],
  }

  const story = Story.start(NewChatNoDeps, {
    project: null,
    live: true,
    skillsInSlashMenu: true,
    models: noModelPreferences,
  })
    .loaded('newChat', {
      ...choices,
      projects: [...choices.projects, { name: 'other', path: '/other' }],
    })
    .loaded('checkout', checkout)

  const edited = NewChatMessage.EditedDraft({ message: chipped, caret: null })

  const same = story.send(edited).send(NewChatMessage.PickedProject({ value: 'project:/fixture' }))
    .model.message

  const otherProject = story
    .send(edited)
    .send(NewChatMessage.PickedProject({ value: 'project:/other' }))
    .loaded('checkout', { ...checkout, project: '/other' }).model.message

  const newWorktree = story
    .send(edited)
    .send(NewChatMessage.PickedCheckout({ value: 'worktree:new' })).model.message

  expect([same, otherProject, newWorktree]).toEqual([
    chipped,
    { text, mentions: [] },
    { text, mentions: [] },
  ])
})

test('creates the chat with a fresh input ID after only the branch changes', () => {
  const story = startedChat({ ...checkout, current: 'main', branches: ['main', 'audit', 'fix'] })

  story
    .send(NewChatMessage.EditedDraft({ message: { text: 'Hello', mentions: [] }, caret: null }))
    .send(NewChatMessage.PickedCheckout({ value: 'worktree:new' }))
    .send(NewChatMessage.PickedCheckout({ value: 'branch:audit' }))

  const sent = failedCreate(story, 'first')

  story.send(NewChatMessage.PickedCheckout({ value: 'branch:fix' }))

  expect([sent, failedCreate(story, 'second')]).toMatchObject([
    { inputId: 'first', checkout: { _tag: 'Branch', branch: 'audit' } },
    { inputId: 'second', checkout: { _tag: 'Branch', branch: 'fix' } },
  ])
})

test('uses a fresh input ID when an automatic branch gets an explicit name', () => {
  const story = startedChat({ ...checkout, current: 'main', branches: ['main'] })

  story.send(NewChatMessage.EditedDraft({ message: { text: 'Hello', mentions: [] }, caret: null }))

  const automatic = failedCreate(story, 'automatic')

  story.send(NewChatMessage.PickedBranchName({ name: 'feature/Login' }))

  const named = failedCreate(story, 'named')

  expect([automatic, named]).toMatchObject([
    { inputId: 'automatic', checkout: { _tag: 'NewWorktree', base: 'main' } },
    { inputId: 'named', checkout: { _tag: 'NewWorktree', base: 'main', name: 'feature/Login' } },
  ])
})

test('ends the drag over the new chat when the images drop', () => {
  const story = Story.start(NewChatNoDeps, {
    project: null,
    live: true,
    skillsInSlashMenu: true,
    models: noModelPreferences,
  })
    .loaded('newChat', choices)
    .loaded('checkout', checkout)
    .send(NewChatMessage.DraggedFilesIn())
    .send(
      NewChatMessage.AddedImages({
        images: [
          { key: ImageKey.make('dropped'), file: new File(['d'], 'd.png', { type: 'image/png' }) },
        ],
      }),
    )
    .keepPending(UploadImage)

  expect(story.model.draggingFiles).toBe(false)
})
