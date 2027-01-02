import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { HtmlCommand } from 'effect/ui/html'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import {
  blankEditor,
  threadDetail,
  threadScene,
  threadSummary,
  userMessage,
  workspaceOf,
} from './app-scene.test-utils.ts'
import { defaultPreferences } from './settings/preferences.ts'
import type { Preferences } from './settings/preferences.ts'
import { FocusPalette } from './workspace/components/CommandPalette.ts'
import { ThreadFind, ThreadFindEvents } from './workspace/components/ThreadFind.ts'
import { GetThreadLocation } from './workspace/thread-organization.ts'

const id = ThreadId.make('find')
const thread = threadSummary({ id })
const draft = HtmlLocator.role('textbox', { name: 'Message draft' })
const shortcut = { key: 'f', meta: true, editable: true }

const detail = {
  ...threadDetail(thread),
  timeline: [
    userMessage(1, 'Hello'),
    { ...userMessage(2, 'Halfway note'), role: 'Assistant' as const },
  ],
}

const opened = (preferences?: Preferences) =>
  threadScene(workspaceOf(thread), preferences)(detail).expectMount(blankEditor)

const bar = 'find-find'

const searching = (active: boolean) => ThreadFindEvents.ChangedSearch({ searching: active })

test('opens from the keyboard while typing and closes on the first Escape in the composer', () => {
  opened()
    .fireDocument('keydown', shortcut)
    .childEmit(ThreadFind, bar, searching(true))
    .keydown(draft, 'Escape')
    .expectDefaultPrevented()
    .keydown(draft, 'Escape')
    .expectIgnored()
})

test('leaves the shortcut to a terminal that took it, an open dialog and Settings', () => {
  opened()
    .fireDocument('keydown', { ...shortcut, defaultPrevented: true })
    .expectIgnored()
    .fireDocument('keydown', { ...shortcut, modal: true })
    .expectIgnored()
    .click(HtmlLocator.role('button', { name: 'Settings' }))
    .fireDocument('keydown', shortcut)
    .expectIgnored()
})

test('opens from the command palette', () => {
  opened()
    .fireDocument('keydown', { key: 'k', meta: true })
    .mounted(FocusPalette)
    .resolve(GetThreadLocation, { path: '/work/harness', branch: 'main' })
    .keepPending('savedProjects')
    .click(HtmlLocator.role('option', { name: /Find in thread/u }))
    .resolve(HtmlCommand.WaitForPaint, undefined)
    .childEmit(ThreadFind, bar, searching(true))
})

test('shows the intermediate messages that Zen hides only while it searches', () => {
  const note = Locator.text('Halfway note')

  opened({ ...defaultPreferences, workDisplay: 'Zen' })
    .fireDocument('keydown', shortcut)
    .expect(note)
    .toBeAbsent()
    .childEmit(ThreadFind, bar, searching(true))
    .expect(note)
    .toExist()
    .childEmit(ThreadFind, bar, searching(false))
    .expect(note)
    .toBeAbsent()
})
