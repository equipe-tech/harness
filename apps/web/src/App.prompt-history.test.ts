import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import {
  threadDetail,
  threadScene,
  threadSummary,
  userMessage,
  workspaceOf,
} from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { SendThreadInput } from './workspace/components/Composer.ts'
import { emptyMessage } from './workspace/message-draft.ts'
import type { MessageDraft } from './workspace/message-draft.ts'
import { SaveDraft } from './workspace/saved-drafts.ts'

const id = ThreadId.make('thread-history')

const thread: ThreadDetail = {
  ...threadDetail(threadSummary({ id, title: 'History' })),
  timeline: [
    userMessage(1, 'Fix the rounding.'),
    { _tag: 'Message', sequence: 2, role: 'Assistant', text: 'Fixed.', sentAt: null },
    userMessage(3, 'Add a test.'),
  ],
}

const workspace = workspaceOf(thread)

const draft = HtmlLocator.role('textbox', { name: 'Message draft' })

const editor = (value: MessageDraft) =>
  ChipEditor({ value, readOnly: false, acceptsImages: false, autofocus: true })

const plain = (text: string) => editor({ text, mentions: [] })

test('recalls a sent command as text without opening its drawer, and resends it on Enter', () => {
  const view = threadScene(workspace)({ ...thread, timeline: [userMessage(1, '/new')] })
    .expectMount(editor(emptyMessage))
    .keydown(draft, 'ArrowUp')
    .expectMount(plain('/new'))
    .mounted(ChipEditor, { _tag: 'Moved', caret: { start: 4, end: 4 } })
    .expect(HtmlLocator.role('listbox'))
    .toBeAbsent()
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  expect(view.pending.at(-1)?.command.args).toMatchObject({ id, text: '/new' })
})

test('leaves history once the recalled message is edited, even when the edit is undone', () => {
  threadScene(workspace)(thread)
    .expectMount(editor(emptyMessage))
    .keydown(draft, 'ArrowUp')
    .expectMount(plain('Add a test.'))
    .mounted(ChipEditor, {
      _tag: 'Edited',
      message: { text: 'Add a test!', mentions: [] },
      caret: { start: 11, end: 11 },
    })
    .keydown(draft, 'ArrowUp')
    .expectIgnored()
    .mounted(ChipEditor, {
      _tag: 'Edited',
      message: { text: 'Add a test.', mentions: [] },
      caret: { start: 11, end: 11 },
    })
    .keydown(draft, 'ArrowUp')
    .expectIgnored()
    .keydown(draft, 'ArrowDown')
    .expectIgnored()
})

test('saves the shown entry and clears it again on the way back to the empty draft', () => {
  const story = Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspace)
    .loaded('thread', thread)

  story.send(AppMessage.SteppedPromptHistory({ id, step: 'Previous' }))

  story.subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())

  story.send(AppMessage.SteppedPromptHistory({ id, step: 'Next' }))

  story.subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())

  expect(
    story.pending.flatMap(({ command }) => (command.name === SaveDraft.key ? [command.args] : [])),
  ).toEqual([
    { thread: id, message: { text: 'Add a test.', mentions: [] } },
    { thread: id, message: emptyMessage },
  ])
})
