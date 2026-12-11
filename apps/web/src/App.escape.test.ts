import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'

import { threadScene } from './app-scene.test-utils.ts'
import { defaultPreferences } from './settings/preferences.ts'
import type { Preferences } from './settings/preferences.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { CancelThreadRun } from './workspace/components/Composer.ts'
import { emptyMessage } from './workspace/message-draft.ts'

const id = ThreadId.make('thread-escape')
const runId = RunId.make('run-escape')

const running: ThreadDetail = {
  id,
  project: '/work/harness',
  projectName: 'harness',
  title: 'Escape',
  provider: 'Codex',
  status: 'Running',
  runId,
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
      project: running.project,
      projectName: running.projectName,
      title: running.title,
      provider: running.provider,
      status: running.status,
      lastActivityAt: running.lastActivityAt,
    },
  ],
  preview: false,
}

const blankEditor = ChipEditor({
  value: emptyMessage,
  readOnly: false,
  acceptsImages: false,
  autofocus: true,
})

const opened = (detail: ThreadDetail, preferences?: Preferences) =>
  threadScene(workspace, preferences)(detail).expectMount(blankEditor)

const stopping = (detail: ThreadDetail) =>
  opened(detail, { ...defaultPreferences, escapeStopsRun: true })

const draft = HtmlLocator.role('textbox', { name: 'Message draft' })
const commands = HtmlLocator.role('listbox', { name: 'Commands' })
const sidebarToggle = HtmlLocator.role('button', { name: 'Toggle workspace sidebar' })

test('stops the running agent on a plain Escape in the composer once, when the setting is on', () => {
  const view = stopping(running)
    .keydown(draft, 'Escape', { repeat: true })
    .expectIgnored()
    .keydown(draft, 'Escape', { shift: true })
    .expectIgnored()
    .keydown(draft, 'Escape', { composing: true })
    .expectIgnored()
    .keydown(draft, 'Escape')
    .expectDefaultPrevented()
    .expectExact(CancelThreadRun)

  expect(view.pending.at(-1)?.command.args).toEqual({ id, runId })

  view.keepPending(CancelThreadRun).keydown(draft, 'Escape').expectIgnored()
})

test('stops the running agent on Escape outside every field only with the setting on', () => {
  opened(running)
    .keydown(draft, 'Escape')
    .expectIgnored()
    .fireDocument('keydown', { key: 'Escape' })
    .expectIgnored()

  stopping({ ...running, status: 'Idle' })
    .fireDocument('keydown', { key: 'Escape' })
    .expectIgnored()

  const view = stopping(running)
    .fireDocument('keydown', { key: 'Escape', editable: true })
    .expectIgnored()
    .fireDocument('keydown', { key: 'Escape', defaultPrevented: true })
    .expectIgnored()
    .fireDocument('keydown', { key: 'Escape' })
    .expectExact(CancelThreadRun)

  expect(view.pending.at(-1)?.command.args).toEqual({ id, runId })
})

test('closes the composer drawer before Escape stops the run', () => {
  stopping(running)
    .mounted(ChipEditor, {
      _tag: 'Edited',
      message: { text: '/', mentions: [] },
      caret: { start: 1, end: 1 },
    })
    .loaded('skills', [])
    .expect(commands)
    .toExist()
    .keydown(draft, 'Escape')
    .expectDefaultPrevented()
    .expectNone()
    .expect(commands)
    .toBeAbsent()
    .keydown(draft, 'Escape')
    .expectExact(CancelThreadRun)
})

test('closes the open sidebar panel before Escape stops the run', () => {
  stopping(running)
    .mediaQuery('(max-width: 760px)', true)
    .click(sidebarToggle)
    .expect(sidebarToggle)
    .toHaveAttribute('aria-expanded', 'true')
    .fireDocument('keydown', { key: 'Escape', editable: true })
    .expectNone()
    .expect(sidebarToggle)
    .toHaveAttribute('aria-expanded', 'false')
    .fireDocument('keydown', { key: 'Escape' })
    .expectExact(CancelThreadRun)
})

test('leaves Escape to an open menu and stops the run once it closes', () => {
  stopping(running)
    .childEmit(
      Menu,
      'thread-options',
      MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: null }),
    )
    .fireDocument('keydown', { key: 'Escape' })
    .expectIgnored()
    .keydown(draft, 'Escape')
    .expectIgnored()
    .childEmit(Menu, 'thread-options', MenuEvents.RequestedClose({ reason: 'escape-key' }))
    .fireDocument('keydown', { key: 'Escape' })
    .expectExact(CancelThreadRun)
})
