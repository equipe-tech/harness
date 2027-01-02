import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import {
  imageAttachment,
  imageUpload,
} from '../../../packages/agent-loop/src/attachment.fixture.ts'
import {
  edited,
  threadDetail,
  threadScene,
  threadSummary,
  workspaceOf,
} from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { button } from './button-locator.fixture.ts'
import { ImageKey } from './workspace/attachment-draft.ts'
import { ChangeStash } from './workspace/change-stash.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { UploadImage } from './workspace/components/UploadImage.ts'
import { FocusComposer } from './workspace/composer-field.ts'
import { blankNewChatDraft } from './workspace/new-chat-draft.ts'
import { SaveDraft, SaveNewChatDraft } from './workspace/saved-drafts.ts'
import { StashOwner } from './workspace/stash-panel.ts'
import type { StashedDraft } from './workspace/stashed-draft.ts'

const id = ThreadId.make('writing')
const owner = StashOwner.Thread({ id })
const summary = threadSummary({ id, title: 'Writing' })
const thread = threadDetail(summary)
const workspace = workspaceOf(summary)
const place = { project: summary.project, thread: id }
const stash = AppMessage.RequestedStash({ owner, repeated: false })

const stashed = (key: string, text: string): StashedDraft => ({
  id: key,
  savedAt: 1,
  message: { text, mentions: [] },
  images: [],
  place,
})

const typed = (text: string) =>
  AppMessage.EditedDraft({ id, message: { text, mentions: [] }, caret: null })

const story = (detail = thread) =>
  Story.start(AppNoDeps, { selected: id }).loaded('workspace', workspace).loaded('thread', detail)

const textOf = ({ model }: ReturnType<typeof story>) => model.drafts[id]?.message.text

test('clears the composer only after the stash is stored, and a second press adds nothing', () => {
  const view = story()
    .send(typed('Fix the build '))
    .send(stash)
    .send(stash)
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('raced') }))
    .expectExact(ChangeStash)

  expect(textOf(view)).toBe('Fix the build ')

  expect(view.pending[0]?.command.args).toMatchObject({
    operation: {
      _tag: 'Add',
      content: { message: { text: 'Fix the build', mentions: [] }, images: [], place },
    },
  })

  view
    .resolve(ChangeStash, { entries: [stashed('a', 'Fix the build')], taken: null })
    .expectExact(SaveDraft)

  expect(textOf(view)).toBe('')
})

test('keeps the draft and says why when storage refuses it', () => {
  const view = story().send(typed('Fix the build')).send(stash).fail(ChangeStash, 'Unsaved')

  expect(textOf(view)).toBe('Fix the build')

  expect(view.model.stash).toMatchObject({ busy: [], notice: { owner, reason: 'Unsaved' } })
})

test('keeps text that arrived while the stash was being stored', () => {
  const view = story()
    .send(typed('First'))
    .send(stash)
    .send(typed('First and more'))
    .resolve(ChangeStash, { entries: [stashed('a', 'First')], taken: null })
    .expectNone()

  expect(textOf(view)).toBe('First and more')
})

test('does not stash a message that is being sent or a draft behind a question', () => {
  const sending = story()
    .send(typed('Fix the build'))
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('first') }))
    .send(stash)
    .expectExact(SaveDraft)

  expect(sending.model.stash.notice).toBeNull()

  story({
    ...thread,
    status: 'Waiting',
    pendingQuestion: {
      runId: RunId.make('run'),
      toolCallId: ToolCallId.make('ask'),
      questions: [{ question: 'Which format?', field: 'ShortText', options: [] }],
    },
  })
    .send(typed('Hidden'))
    .send(stash)
    .expectNone()
})

test('waits for an upload before it stashes the image', () => {
  const file = new File([imageUpload.bytes], imageUpload.name, { type: imageUpload.mediaType })
  const key = ImageKey.make('shot')

  const view = story()
    .send(AppMessage.AddedImages({ id, images: [{ key, file }] }))
    .keepPending(UploadImage)
    .send(stash)
    .expectExact(UploadImage)

  expect(view.model.stash.notice?.reason).toBe('Uploading')

  view.resolve(UploadImage, imageAttachment).send(stash).expectExact(ChangeStash)

  expect(view.pending[0]?.command.args).toMatchObject({
    operation: { content: { images: [{ key, file }] } },
  })
})

test('an empty composer restores the only draft, or opens the list when there are more', () => {
  const only = stashed('a', 'Only one')

  const view = story()
    .send(AppMessage.LoadedStash({ entries: [only] }))
    .send(stash)
    .resolve(ChangeStash, { entries: [], taken: only })
    .expectExact(FocusComposer, SaveDraft)

  expect(textOf(view)).toBe('Only one')

  const several = story()
    .send(AppMessage.LoadedStash({ entries: [only, stashed('b', 'Second')] }))
    .send(stash)
    .expectNone()

  expect(several.model.stash.open).toEqual(owner)
})

const restoring = () =>
  story()
    .send(AppMessage.LoadedStash({ entries: [stashed('a', 'Stashed')] }))
    .send(typed('Current '))
    .send(AppMessage.PickedStashedDraft({ owner, id: 'a' }))

test('restores below the current draft and uploads its images again', () => {
  const file = new File([imageUpload.bytes], imageUpload.name, { type: imageUpload.mediaType })
  const images = [{ key: ImageKey.make('shot'), file }]

  const view = restoring()
    .resolve(ChangeStash, { entries: [], taken: { ...stashed('a', 'Stashed'), images } })
    .expectExact(UploadImage, FocusComposer, SaveDraft)

  expect(textOf(view)).toBe('Current\n\nStashed')
})

test('keeps the draft in the stash when its removal fails or another window took it first', () => {
  const failed = restoring().fail(ChangeStash, 'Unsaved')

  expect([textOf(failed), failed.model.stash.entries.length]).toEqual(['Current ', 1])

  const late = restoring().resolve(ChangeStash, { entries: [], taken: null })

  expect([textOf(late), late.model.stash.notice?.reason]).toEqual(['Current ', 'Gone'])
})

test('stashes New chat and keeps its project, checkout and model', () => {
  const written = {
    ...blankNewChatDraft,
    project: summary.project,
    branchName: null,
    newWorktree: true,
    message: { text: 'Plan the release', mentions: [] },
  }

  const view = Story.start(AppNoDeps, { selected: null, initialNewChatDraft: written })
    .loaded('workspace', { threads: [], preview: false })
    .keepPending('projects')
    .send(AppMessage.StartedChat({}))
    .send(
      AppMessage.RequestedStash({
        owner: StashOwner.Chat({ project: null, group: null }),
        repeated: false,
      }),
    )
    .resolve(ChangeStash, { entries: [stashed('a', 'Plan the release')], taken: null })
    .expectExact(SaveNewChatDraft)

  expect(view.model.newChatDraft).toEqual({
    ...written,
    message: { text: '', mentions: [] },
    images: [],
  })
})

const field = HtmlLocator.role('textbox', { name: 'Message draft' })

const scene = () => threadScene(workspace)(thread).mounted(ChipEditor, edited('Fix the build'))

test('claims the key in the composer and leaves a held key without a second stash', () => {
  const view = scene()
    .keydown(field, 's', { meta: true })
    .keydown(field, 's', { meta: true, repeat: true })
    .expectExact(ChangeStash)

  expect(view.defaultPrevented).toBe(true)
})

test('takes the key from the page but not from a terminal, a dialog or Settings', () => {
  const press = { key: 's', ctrl: true }

  scene().fireDocument('keydown', press).expectExact(ChangeStash)

  scene()
    .fireDocument('keydown', { ...press, editable: true })
    .expectIgnored()

  scene()
    .fireDocument('keydown', { ...press, modal: true })
    .expectIgnored()

  scene().click(button('Settings')).fireDocument('keydown', press).expectIgnored()
})
