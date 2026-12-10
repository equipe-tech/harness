import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { WorktreeOutcome } from '@harness/contracts/workspace-rpc'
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

  story.subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())

  expect([shown, savedArgs(story)]).toEqual([
    restored,
    [
      { thread: id, message: edited },
      { thread: id, message: { text: '', mentions: [] } },
    ],
  ])
})

test('clears the stored draft of a deleted thread', () => {
  const story = Story.start(AppNoDeps, {
    selected: null,
    initialDrafts: [{ thread: id, message: restored }],
  }).keepPending('workspace')

  story.send(AppMessage.DeletedThread({ id, worktree: WorktreeOutcome.cases.None.make({}) }))

  story.subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())

  expect(savedArgs(story)).toEqual([{ thread: id, message: { text: '', mentions: [] } }])
})
