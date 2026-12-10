import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError, WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import { Story } from 'effect/ui/testing'

import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { SendThreadInput } from './workspace/components/Composer.ts'
import { ChipTarget } from './workspace/message-draft.ts'
import { SaveDraft } from './workspace/saved-drafts.ts'

const id = ThreadId.make('thread-saved')
const file = ChipTarget.File({ path: 'src/app.ts' })
const restored = { text: 'Open @src/app.ts', mentions: [{ start: 5, end: 16, target: file }] }

const savedArgs = (story: ReturnType<typeof Story.start<typeof AppNoDeps>>) =>
  story.pending.flatMap(({ command }) => (command.name === SaveDraft.key ? [command.args] : []))

test('restores a saved draft and clears its stored entry once the input is accepted', () => {
  const story = Story.start(AppNoDeps, {
    selected: id,
    initialDrafts: [{ thread: id, message: restored }],
  }).keepPending('workspace')

  const shown = story.model.drafts[id]?.message
  const edited = { ...restored, text: `${restored.text} now` }

  story.send(AppMessage.EditedDraft({ id, message: edited, caret: null }))

  story.subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())

  story.send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('sent') }))

  story.resolve(SendThreadInput, InputId.make('sent'))

  expect([shown, savedArgs(story), story.model.unsavedDrafts]).toEqual([
    restored,
    [
      { thread: id, message: edited },
      { thread: id, message: { text: '', mentions: [] } },
    ],
    [],
  ])
})

test('clears the stored draft of a deleted thread', () => {
  const story = Story.start(AppNoDeps, {
    selected: null,
    initialDrafts: [{ thread: id, message: restored }],
  }).keepPending('workspace')

  story.send(AppMessage.DeletedThread({ id, worktree: WorktreeOutcome.cases.None.make({}) }))

  expect([savedArgs(story), story.model.unsavedDrafts]).toEqual([
    [{ thread: id, message: { text: '', mentions: [] } }],
    [],
  ])
})

test('re-sends a restored unconfirmed draft with its input ID until its text changes', () => {
  const resent = (text: string) => {
    const story = Story.start(AppNoDeps, {
      selected: id,
      initialDrafts: [
        {
          thread: id,
          message: { text: 'Ship it', mentions: [] },
          submitted: { id, inputId: InputId.make('first'), text: 'Ship it' },
        },
      ],
    }).keepPending('workspace')

    story.send(AppMessage.EditedDraft({ id, message: { text, mentions: [] }, caret: null }))

    story.send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('second') }))

    return story.pending.flatMap(({ command }) =>
      command.name === SendThreadInput.key ? [command.args] : [],
    )
  }

  expect([resent('Ship it'), resent('Ship it now')]).toEqual([
    [{ id, inputId: 'first', text: 'Ship it' }],
    [{ id, inputId: 'second', text: 'Ship it now' }],
  ])
})

test('saves an unconfirmed submission with its draft', () => {
  const story = Story.start(AppNoDeps, { selected: id }).keepPending('workspace')
  const message = { text: 'Ship it', mentions: [] }

  story.send(AppMessage.EditedDraft({ id, message, caret: null }))

  story.subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())

  story.send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('first') }))

  story.fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))

  story.subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())

  expect(savedArgs(story)).toEqual([
    { thread: id, message },
    { thread: id, message, submitted: { id, inputId: 'first', text: 'Ship it' } },
  ])
})
