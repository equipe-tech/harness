import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { CreateThread as Request, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ProjectCheckout } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Story } from 'effect/ui/testing'

import { imageAttachment } from '../../../../../packages/agent-loop/src/attachment.fixture.ts'
import { ImageKey } from '../attachment-draft.ts'
import { ChipTarget } from '../message-draft.ts'
import { NewChatEvents } from '../new-chat-definition.ts'
import { NewChatMessage } from '../new-chat-state.ts'
import { fixtureCheckout, fixtureChoices, newChatProps } from './NewChat.test-utils.ts'
import { CreateThread, NewChatNoDeps } from './NewChat.ts'
import { UploadImage } from './UploadImage.ts'

const startedChat = (loaded: ProjectCheckout = fixtureCheckout) =>
  Story.start(NewChatNoDeps, newChatProps)
    .loaded('newChat', fixtureChoices)
    .loaded('checkout', loaded)

const submittedEvent = (
  story: ReturnType<typeof startedChat>,
  inputId: InputId,
  projectName = 'fixture',
) => {
  const request = Schema.decodeUnknownSync(Request)(story.pending.at(-1)?.command.args)
  const { checkout } = request

  return NewChatEvents.Submitted({
    inputId,
    starting: {
      request,
      projectName,
      provider: 'Codex',
      host: 'fixture',
      ...(checkout._tag === 'Branch' && { branch: checkout.branch }),
    },
  })
}

test('opens the created chat after a model pick while the chat is created', () => {
  const id = ThreadId.make('created')

  const story = startedChat()

  story.send(NewChatMessage.EditedDraft({ message: { text: 'Hello', mentions: [] }, caret: null }))

  story.send(NewChatMessage.SubmittedDraft({ newInputId: InputId.make('input') }))

  story
    .emitted(submittedEvent(story, InputId.make('input')))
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
    ...newChatProps,
    models: { picker: null, default: { model: 'sol', thinking: 'low', speed: 'fast' } },
  })
    .loaded('newChat', fixtureChoices)
    .loaded('checkout', fixtureCheckout)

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

  const story = startedChat()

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

  const story = startedChat()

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

const failedCreate = (
  story: ReturnType<typeof startedChat>,
  newInputId: string,
  expectedInputId = newInputId,
  projectName?: string,
) => {
  story.send(NewChatMessage.SubmittedDraft({ newInputId: InputId.make(newInputId) }))

  story.expectExact(CreateThread)

  const args = story.pending.at(-1)?.command.args

  const inputId = InputId.make(expectedInputId)

  story
    .emitted(submittedEvent(story, inputId, projectName))
    .fail(CreateThread, new WorkspaceError({ reason: 'Unavailable' }))
    .emitted(NewChatEvents.FailedSubmission({ inputId, reason: 'Unavailable' }))

  return args
}

const lateCapabilities = () => {
  const work = { provider: 'Codex', id: 'work', label: 'Work' } as const
  const personal = { provider: 'Codex', id: 'personal', label: 'Personal' } as const

  return startedChat()
    .loaded('newChat', { ...fixtureChoices, accounts: [work, personal] })
    .send(NewChatMessage.EditedDraft({ message: { text: 'Hello', mentions: [] }, caret: null }))
    .send(NewChatMessage.RequestedOpenMenu({ menu: 'Model' }))
    .keepPending('usage')
    .send(
      NewChatMessage.PickedModelSettings({
        settings: { model: 'sol', account: 'personal', thinking: 'high', speed: 'fast' },
      }),
    )
    .emitted(NewChatEvents.ChangedDestination())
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

  story
    .send(NewChatMessage.PickedModelSettings({ settings }))
    .emitted(NewChatEvents.ChangedDestination())

  expect(story.model.settings).toEqual(settings)

  story
    .send(NewChatMessage.PickedModelSettings({ settings: { ...settings, thinking: 'low' } }))
    .emitted(NewChatEvents.ChangedDestination())

  expect(failedCreate(story, 'input')).toMatchObject({ thinking: 'low', speed: 'standard' })
})

test('rejects a folder pick after the path changes while the next list is pending', () => {
  const story = startedChat()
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

test('picks the saved project of a folder that is reached through a symlink', () => {
  const story = startedChat()
    .send(NewChatMessage.RequestedOpenMenu({ menu: 'Project' }))
    .send(NewChatMessage.EditedMenuSearch({ menu: 'Project', text: '/work/' }))
    .loaded('folders', [
      {
        path: '/work/app',
        project: '/data/app',
        name: 'app',
        git: true,
        branch: 'main',
        added: true,
      },
    ])
    .send(NewChatMessage.PickedProject({ value: 'folder:/work/app' }))

  expect(story.model).toMatchObject({ open: null, project: '/data/app' })
})

const typedCommand = (text: string) =>
  NewChatMessage.EditedDraft({
    message: { text, mentions: [] },
    caret: { start: text.length, end: text.length },
  })

test('ignores an outdated command selection after the last character changed the query', () => {
  const story = startedChat()
    .send(typedCommand('/mo'))
    .loaded('skills', [])
    .send(typedCommand('/mox'))
    .send(NewChatMessage.RanCommand({ name: 'model' }))

  expect(story.model).toMatchObject({ message: { text: '/mox' }, open: null })
})

test('creates the chat with the exact text and a fresh input ID when only its spaces change', () => {
  const story = startedChat()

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
  const story = startedChat()

  story.send(NewChatMessage.EditedDraft({ message: { text: 'Hello', mentions: [] }, caret: null }))

  const sent = failedCreate(story, 'first')
  const retried = failedCreate(story, 'second', 'first')

  story
    .send(NewChatMessage.AddedProject({ project: { name: 'Other app', path: '/other' } }))
    .loaded('checkout', { ...fixtureCheckout, project: '/other' })

  const moved = failedCreate(story, 'third', 'third', 'Other app')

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

  const story = Story.start(NewChatNoDeps, newChatProps)
    .loaded('newChat', {
      ...fixtureChoices,
      projects: [...fixtureChoices.projects, { name: 'other', path: '/other' }],
    })
    .loaded('checkout', fixtureCheckout)

  const edited = NewChatMessage.EditedDraft({ message: chipped, caret: null })

  const same = story
    .send(edited)
    .send(NewChatMessage.PickedProject({ value: 'project:/fixture' }))
    .emitted(NewChatEvents.ChangedDestination()).model.message

  const otherProject = story
    .send(edited)
    .send(NewChatMessage.PickedProject({ value: 'project:/other' }))
    .emitted(NewChatEvents.ChangedDestination())
    .loaded('checkout', { ...fixtureCheckout, project: '/other' }).model.message

  const newWorktree = story
    .send(edited)
    .send(NewChatMessage.PickedCheckout({ value: 'worktree:new' })).model.message

  expect([same, otherProject, newWorktree]).toEqual([
    chipped,
    { text, mentions: [] },
    { text, mentions: [] },
  ])
})

test('keeps a thread and a group mention across checkouts but not across projects', () => {
  const message = {
    text: '@Plan and @Shipping',
    mentions: [
      { start: 0, end: 5, target: ChipTarget.Thread({ thread: ThreadId.make('plan') }) },
      { start: 10, end: 19, target: ChipTarget.Group({ group: 'ship' }) },
    ],
  }

  const story = Story.start(NewChatNoDeps, newChatProps)
    .loaded('newChat', {
      ...fixtureChoices,
      projects: [...fixtureChoices.projects, { name: 'other', path: '/other' }],
    })
    .loaded('checkout', fixtureCheckout)
    .send(NewChatMessage.EditedDraft({ message, caret: null }))
    .send(NewChatMessage.PickedCheckout({ value: 'worktree:new' }))

  expect(story.model.message).toEqual(message)

  story.send(NewChatMessage.PickedProject({ value: 'project:/other' }))

  expect(story.model.message).toEqual({ text: '@Plan and @Shipping', mentions: [] })
})

test('creates the chat with a fresh input ID after only the branch changes', () => {
  const story = startedChat({
    ...fixtureCheckout,
    current: 'main',
    branches: ['main', 'audit', 'fix'],
  })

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

test('turns a file chip into text that refers to nothing when the checkout changes', () => {
  const label = '@docs/[[group:ship]].md'

  const message = {
    text: `Read ${label} and [[group:own]]`,
    mentions: [{ start: 5, end: 28, target: ChipTarget.File({ path: 'docs/[[group:ship]].md' }) }],
  }

  const moved = (pick: typeof NewChatMessage.Type) =>
    startedChat({ ...fixtureCheckout, branches: ['main'] })
      .send(NewChatMessage.EditedDraft({ message, caret: null }))
      .send(pick).model.message

  const text = { text: 'Read @docs/[group:ship]].md and [[group:own]]', mentions: [] }

  expect([
    moved(NewChatMessage.PickedCheckout({ value: 'worktree:new' })),
    moved(NewChatMessage.PickedCheckout({ value: 'branch:main' })),
  ]).toEqual([text, text])
})
