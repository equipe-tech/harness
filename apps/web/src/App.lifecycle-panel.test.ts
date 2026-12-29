import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Dialog, DialogEvents, Menu, MenuEvents } from 'effect/ui/kit'
import { Locator } from 'effect/ui/testing'

import { ChangeThreadLifecycle } from './app-lifecycle.ts'
import { blankEditor, issued, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { button as panelButton } from './button-locator.fixture.ts'
import { sidebarDrag } from './workspace/components/SidebarDrag.ts'
import { ArchiveThread } from './workspace/components/ThreadArchive.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { SaveShellLayout } from './workspace/shell-layout.ts'

const notes: ThreadSummary = {
  id: ThreadId.make('notes'),
  title: 'Notes',
  project: '/suite',
  projectName: 'Suite',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
}

const plan = { ...notes, id: ThreadId.make('plan'), title: 'Plan', group: { id: 'qa', name: 'QA' } }

const done: ThreadSummary = {
  ...plan,
  id: ThreadId.make('checks'),
  title: 'Checks',
  lifecycle: { state: 'Completed', revision: 'completed', at: 1 },
}

const afterChange = () =>
  threadScene({ threads: [notes, plan, done], preview: false })(threadDetail(notes))
    .expectMount(blankEditor)
    .expectMount(sidebarDrag([notes, plan], null, AppMessage.DroppedThreads))
    .childEmit(Menu, 'thread-menu-notes', MenuEvents.Picked({ value: 'Never' }))
    .resolve(ChangeThreadLifecycle, { state: 'Active', revision: 'excluded', never: true, at: 10 })
    .expect(panelButton('Undo'))
    .toExist()

test('makes selection and group editing reachable without an inert Undo after a lifecycle result', () => {
  afterChange()
    .click(panelButton('Select Plan'))
    .childEmit(Menu, 'selection-options', MenuEvents.Picked({ value: 'Create' }))
    .type(HtmlLocator.label('Group name'), 'Ship')
    .expect(panelButton('Undo'))
    .toBeAbsent()
    .childEmit(Dialog, 'group-dialog', DialogEvents.RequestedClose({ reason: 'close-press' }))
    .click(panelButton('Clear selection'))
    .expect(panelButton('Clear selection'))
    .toBeAbsent()
})

test('prioritizes the completed group archive review over an earlier lifecycle result', () => {
  const key = 'group-options-["/suite","qa"]'

  const scene = afterChange()
    .childEmit(Menu, key, MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: null }))
    .childEmit(Menu, key, MenuEvents.Picked({ value: 'ArchiveCompleted' }))
    .expect(panelButton('Undo'))
    .toBeAbsent()
    .click(panelButton('Confirm archive (1)'))
    .expectExact(issued(ArchiveThread.make({ id: done.id, completedRevision: 'completed' })))
    .fail(ArchiveThread, new WorkspaceError({ reason: 'ServerOutdated' }))

  expect(scene.all(Locator.className('bulk-thread-items')).map(Locator.textOf)).toEqual([
    'ChecksNot archived. Update the Harness server to archive completed threads.',
  ])
})

test('reveals the Snooze review when the Inbox triage header starts it from a hidden sidebar', () => {
  const unread: ThreadSummary = {
    ...notes,
    status: 'Done',
    alert: { kind: 'Done', sequence: 3 },
  }

  const sidebar = HtmlLocator.role('complementary', { name: 'Workspace' })
  const triage = HtmlLocator.role('group', { name: 'Inbox triage' })

  threadScene({ threads: [unread], preview: false })(threadDetail(unread))
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: /^Inbox/ }))
    .keepPending('inboxPreviews')
    .click(Locator.className('inbox-row'))
    .resolve(RememberThread, undefined)
    .click(HtmlLocator.role('button', { name: 'Collapse workspace sidebar' }))
    .resolve(SaveShellLayout, Component.noop)
    .expect(sidebar)
    .toHaveAttribute('class', 'sidebar')
    .click(Locator.inside(triage, HtmlLocator.role('button', { name: 'Snooze' })))
    .expect(panelButton('Snooze (1)'))
    .toExist()
    .expect(sidebar)
    .toHaveAttribute('class', 'sidebar sidebar-open')
    .expect(HtmlLocator.role('button', { name: 'Collapse workspace sidebar' }))
    .toExist()
})

test('distinguishes fixed durations from local evening, morning and next Monday presets', () => {
  for (const [label, date] of [
    ['30 min', '2035-04-03T13:04'],
    ['Later today', '2035-04-03T18:00'],
    ['Tomorrow morning', '2035-04-04T09:00'],
    ['Next week', '2035-04-09T09:00'],
  ] as const) {
    threadScene({ threads: [notes], preview: false })(threadDetail(notes))
      .expectMount(blankEditor)
      .subscription(
        'sidebar-clock',
        AppMessage.UpdatedSidebarTime({ now: Date.parse('2035-04-03T12:34') }),
      )
      .childEmit(Menu, 'thread-menu-notes', MenuEvents.Picked({ value: 'Snooze' }))
      .click(panelButton(label))
      .click(panelButton('Snooze (1)'))
      .expectExact(
        issued(
          ChangeThreadLifecycle.make({
            id: notes.id,
            sequence: 0,
            revision: null,
            change: { _tag: 'Snooze', until: Date.parse(date), wakeOnResult: true },
          }),
        ),
      )
  }
})
