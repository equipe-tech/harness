import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import { threadScene } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import type { FieldChange } from './workspace/components/ChipEditor.ts'
import { CancelThreadRun, SendThreadInput } from './workspace/components/Composer.ts'
import { ArchiveThread } from './workspace/components/ThreadArchive.ts'
import { emptyMessage } from './workspace/message-draft.ts'

const id = ThreadId.make('thread-drawer')
const runId = RunId.make('run-drawer')

const thread: ThreadDetail = {
  id,
  project: '/work/harness',
  projectName: 'harness',
  title: 'Drawer',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
  sequence: 0,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
}

const workspace: Workspace = {
  threads: [
    {
      id,
      project: thread.project,
      projectName: thread.projectName,
      title: thread.title,
      provider: thread.provider,
      status: thread.status,
      lastActivityAt: thread.lastActivityAt,
    },
  ],
  preview: false,
}

const scene = threadScene(workspace)

const edited = (text: string, caret = text.length): FieldChange => ({
  _tag: 'Edited',
  message: { text, mentions: [] },
  caret: { start: caret, end: caret },
})

const moved = (caret: number): FieldChange => ({
  _tag: 'Moved',
  caret: { start: caret, end: caret },
})

const draft = HtmlLocator.role('textbox', { name: 'Message draft' })
const commands = HtmlLocator.role('listbox', { name: 'Commands' })
const rows = HtmlLocator.role('option')
const active = Locator.and(rows, Locator.attr('aria-selected', 'true'))
const row = (name: string) => Locator.inside(rows, Locator.text(name, { exact: true }))
const emptied = ChipEditor({ value: emptyMessage, readOnly: false, acceptsImages: false })

test('opens Commands on a slash, moves with the arrows, and runs the active row on Enter', () => {
  const view = scene({ ...thread, status: 'Running', runId })
    .mounted(ChipEditor, edited('/'))
    .expect(rows)
    .toHaveCount(2)
    .expect(active)
    .toHaveText(/^\/stop/)
    .keydown(draft, 'ArrowDown')

  expect(view.defaultPrevented).toBe(true)

  view
    .expect(active)
    .toHaveText(/^\/new/)
    .keydown(draft, 'ArrowDown')
    .expect(active)
    .toHaveText(/^\/stop/)
    .keydown(draft, 'ArrowUp')
    .expect(active)
    .toHaveText(/^\/new/)
    .keydown(draft, 'ArrowUp')
    .keydown(draft, 'Enter', { composing: true })
    .expectIgnored()
    .keydown(draft, 'Enter')
    .expectExact(CancelThreadRun)

  expect(view.pending.at(-1)?.command.args).toEqual({ id, runId })

  view.expectMount(emptied).expect(commands).toBeAbsent()
})

test('filters the rows, shows one line when nothing matches, and sends that text on Enter', () => {
  const view = scene(thread)
    .mounted(ChipEditor, edited('Then /AR'))
    .expect(rows)
    .toHaveCount(1)
    .expect(active)
    .toHaveText(/^\/archive/)
    .expect(draft)
    .toHaveAttribute('aria-controls')
    .mounted(ChipEditor, edited('Then /depl'))
    .expect(commands)
    .toBeAbsent()
    .expect(draft)
    .toHaveAttribute('aria-controls', false)
    .expect(Locator.text('No matching command'))
    .toExist()
    .keydown(draft, 'Enter')
    .expectExact(SendThreadInput)

  expect(view.pending.at(-1)?.command.args).toMatchObject({ id, text: 'Then /depl' })
})

test('runs the active row on Tab and any row on a click that keeps the focus in the field', () => {
  const tabbed = scene(thread)
    .mounted(ChipEditor, edited('Fix it /'))
    .keydown(draft, 'ArrowDown')
    .keydown(draft, 'Tab')
    .expectExact(ArchiveThread)

  expect(tabbed.pending.at(-1)?.command.args).toEqual({ id })

  const clicked = scene({ ...thread, status: 'Running', runId })
    .mounted(ChipEditor, edited('/'))
    .fire(row('/new'), 'mousedown')

  expect(clicked.defaultPrevented).toBe(true)

  clicked
    .expect(active)
    .toHaveText(/^\/new/)
    .click(row('/stop'))
    .expectExact(CancelThreadRun)
})

test('stays closed inside a word, and closes on Escape until the caret leaves the word', () => {
  const view = scene(thread)
    .mounted(ChipEditor, edited('and/'))
    .expect(commands)
    .toBeAbsent()
    .mounted(ChipEditor, edited('Fix /mo'))
    .expect(commands)
    .toExist()
    .keydown(draft, 'Escape')

  expect(view.defaultPrevented).toBe(true)

  view
    .expect(commands)
    .toBeAbsent()
    .mounted(ChipEditor, edited('Fix /mod'))
    .expect(commands)
    .toBeAbsent()
    .mounted(ChipEditor, moved(2))
    .mounted(ChipEditor, moved(8))
    .expect(commands)
    .toExist()
    .mounted(ChipEditor, moved(3))
    .expect(commands)
    .toBeAbsent()
})

test('opens the model menu of the thread and removes the typed command', () => {
  const story = Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspace)
    .loaded('thread', thread)
    .send(
      AppMessage.EditedDraft({
        id,
        message: { text: 'Use /mo', mentions: [] },
        caret: { start: 7, end: 7 },
      }),
    )
    .send(AppMessage.RanCommand({ id, name: 'model' }))

  expect([story.model.modelMenu, story.model.drafts[id]?.message.text]).toEqual([id, 'Use '])
})

test('starts New chat in the project of the thread that ran /new', () => {
  const story = Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspace)
    .loaded('thread', { ...thread, project: '/work/other' })
    .send(
      AppMessage.EditedDraft({
        id,
        message: { text: '/new', mentions: [] },
        caret: { start: 4, end: 4 },
      }),
    )
    .send(AppMessage.RanCommand({ id, name: 'new' }))

  expect([story.model.composing, story.model.chatProject]).toEqual([true, '/work/other'])
})

const withModelMenu = () =>
  Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspace)
    .loaded('thread', thread)
    .send(AppMessage.ChangedModelMenu({ id, open: true }))

test('closes the thread model menu when New chat or another thread replaces the composer', () => {
  expect([
    withModelMenu().send(AppMessage.StartedChat({})).model.modelMenu,
    withModelMenu().send(AppMessage.PickedThread({ id: ThreadId.make('thread-other') })).model
      .modelMenu,
  ]).toEqual([null, null])
})
