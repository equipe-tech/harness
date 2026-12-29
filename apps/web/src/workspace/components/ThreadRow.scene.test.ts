import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'
import { Locator } from 'effect/ui/testing'

import { SidebarSelection } from '../sidebar-selection.ts'
import { threadRow } from './ThreadRow.ts'
import type { ThreadRowActions } from './ThreadRow.ts'

const thread: ThreadSummary = {
  id: ThreadId.make('notes'),
  project: '/work',
  projectName: 'Work',
  title: 'Notes',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
}

const actions: ThreadRowActions<string> = {
  pickedThread: (id) => `Open ${id}`,
  pickSelection: (id, mode) => `${mode} ${id}`,
  groupAction: (id, action) => `${action} ${id}`,
  requestedLifecycle: (id, action) => `${action} ${id}`,
  hoveredThread: () => 'Hover',
  archivedThread: false,
  unarchivedThread: false,
  deletedThread: false,
  changedThreadMenu: () => 'Menu',
  changedThreadSubmenu: (_, submenu, opened) => `${opened ? 'Open' : 'Close'} ${submenu}`,
  pickedThreadAction: (_, action) => action,
  editedThreadTitle: () => 'Edit',
  submittedThreadTitle: 'Submit',
  cancelledThreadRename: 'Cancel',
}

const Row = Html.component({
  name: 'ThreadRowScene',
  props: Schema.Struct({ thread: ThreadSummary, selection: Schema.NullOr(SidebarSelection) }),
  model: Schema.Struct({}),
  message: Schema.String,
  events: Schema.String,
}).make({
  init: () => ({}),
  update: ($, message) => $.emit(message),
  view: (h) =>
    threadRow(
      h,
      h.props.thread,
      {
        archives: {},
        selected: null,
        selection: h.props.selection,
        sidebarNow: 300_000,
        threadMenu: h.props.thread.group
          ? { id: h.props.thread.id, context: false, opening: 1, location: null, submenu: 'Group' }
          : null,
        threadRename: null,
        threadActionFailure: null,
        pullRequestBadges: {},
      },
      actions,
      true,
      1,
      1,
    ),
})

const open = HtmlLocator.role('button', { name: 'Notes' })
const select = HtmlLocator.role('button', { name: 'Select Notes' })
const complete = HtmlLocator.role('button', { name: 'Complete Notes' })
const menu = 'thread-menu-notes'
const groupMenu = 'thread-menu-notes-Group'

test('gives every project row a second line with its state or last activity', () => {
  const detail = Locator.className('thread-detail')
  const scene = HtmlScene.start(Row, { thread, selection: null }).expect(detail).toHaveText('Idle')

  const rows: ReadonlyArray<readonly [Partial<ThreadSummary>, string]> = [
    [
      { status: 'Waiting', alert: { kind: 'Waiting', sequence: 2, count: 2 } },
      'Waiting for you · 2 questions',
    ],
    [{ status: 'Running', runStartedAt: 60_000 }, 'Running · 4m'],
    [{ status: 'Running', starting: true }, 'Starting'],
    [
      {
        status: 'Failed',
        alert: { kind: 'Failed', sequence: 2, reason: 'InvalidRequest', paused: false },
      },
      'Failed · invalid request',
    ],
    [
      {
        status: 'Failed',
        alert: { kind: 'Failed', sequence: 2, reason: 'UsageLimitReached', paused: true },
      },
      'Paused · usage limit reached',
    ],
    [{ status: 'Done' }, 'Finished'],
    [{ status: 'Done', lastActivityAt: 120_000 }, 'Finished · 3m'],
    [{ status: 'Idle', lastActivityAt: 120_000 }, '3m ago'],
  ]

  for (const [change, text] of rows) {
    scene
      .props({ thread: { ...thread, ...change }, selection: null })
      .expect(detail)
      .toHaveText(text)
  }
})

test('allows snoozing a run and a quota pause but not a question, without offering completion', () => {
  const snooze = MenuEvents.Picked({ value: 'Snooze' })

  const quota: ThreadSummary = {
    ...thread,
    status: 'Failed',
    alert: { kind: 'Failed', sequence: 3, reason: 'UsageLimitReached', paused: true },
  }

  const scene = HtmlScene.start(Row, { thread: { ...thread, status: 'Running' }, selection: null })
    .childEmit(Menu, menu, snooze)
    .emitted('Snooze notes')
    .expect(complete)
    .toBeDisabled()

  scene
    .props({ thread: quota, selection: null })
    .childEmit(Menu, menu, snooze)
    .emitted('Snooze notes')
    .childEmit(Menu, menu, MenuEvents.Picked({ value: 'CompleteNext' }))

  expect(scene.current.emitted).toEqual([])

  scene
    .props({ thread: { ...thread, status: 'Waiting' }, selection: null })
    .childEmit(Menu, menu, snooze)

  expect(scene.current.emitted).toEqual([])
})

test('offers the inverse action for the row and its automatic completion setting until archived', () => {
  const lifecycle = { state: 'Completed', at: 5, revision: 'done', never: true } as const
  const completed = { ...thread, lifecycle }
  const reopen = HtmlLocator.role('button', { name: 'Reopen Notes' })

  const scene = HtmlScene.start(Row, { thread, selection: null })
    .click(complete)
    .emitted('Complete notes')
    .childEmit(Menu, menu, MenuEvents.Picked({ value: 'CompleteNext' }))
    .emitted('CompleteNext notes')
    .childEmit(Menu, menu, MenuEvents.Picked({ value: 'Never' }))
    .emitted('Never notes')
    .props({ thread: completed, selection: null })
    .expect(complete)
    .toBeAbsent()
    .click(reopen)
    .emitted('Reopen notes')
    .childEmit(Menu, menu, MenuEvents.Picked({ value: 'Inherit' }))
    .emitted('Inherit notes')
    .childEmit(Menu, menu, MenuEvents.Picked({ value: 'Snooze' }))

  expect(scene.current.emitted).toEqual([])

  scene
    .props({ thread: { ...completed, archivedAt: 6 }, selection: null })
    .expect(reopen)
    .toBeAbsent()

  scene
    .props({
      thread: { ...thread, lifecycle: { ...lifecycle, state: 'Snoozed' } },
      selection: null,
    })
    .childEmit(Menu, menu, MenuEvents.Picked({ value: 'Wake' }))
    .emitted('Wake notes')
})

test('keeps modifier and explicit selection independent of opening the conversation', () => {
  HtmlScene.start(Row, { thread, selection: null })
    .fire(open, 'click', { meta: true })
    .emitted('Toggle notes')
    .fire(open, 'click', { ctrl: true })
    .emitted('Toggle notes')
    .fire(open, 'click', { shift: true })
    .emitted('Range notes')
    .props({
      thread,
      selection: {
        project: '/work',
        anchor: thread.id,
        expectedMemberships: [{ thread: thread.id, group: null }],
      },
    })
    .expect(open)
    .toHaveAttribute('aria-current', 'false')
    .expect(select)
    .toHaveAttribute('aria-pressed', 'true')
    .click(select)
    .emitted('Toggle notes')
    .click(open)
    .emitted('Open notes')
})

test('offers Mark unread for a seen failure only', () => {
  const failed: ThreadSummary = { ...thread, status: 'Failed', unseenFailure: false }
  const picked = MenuEvents.Picked({ value: 'MarkUnread' })

  const scene = HtmlScene.start(Row, { thread: failed, selection: null })
    .childEmit(Menu, menu, picked)
    .emitted('MarkUnread')
    .props({ thread: { ...failed, unseenFailure: true }, selection: null })
    .childEmit(Menu, menu, picked)

  expect(scene.current.emitted).toEqual([])
})

test('offers removal only for a group member and no selection or grouping for an archived thread', () => {
  const scene = HtmlScene.start(Row, { thread, selection: null })
    .childEmit(Menu, menu, MenuEvents.Picked({ value: 'Select' }))
    .emitted('Toggle notes')
    .childEmit(Menu, menu, MenuEvents.Picked({ value: 'Move' }))
    .emitted('Move notes')
    .childEmit(Menu, menu, MenuEvents.Picked({ value: 'Remove' }))

  expect(scene.current.emitted).toEqual([])

  scene
    .props({ thread: { ...thread, group: { id: 'api', name: 'Release' } }, selection: null })
    .childEmit(Menu, groupMenu, MenuEvents.Picked({ value: 'Move' }))
    .emitted('Move notes')
    .childEmit(Menu, groupMenu, MenuEvents.Picked({ value: 'Remove' }))
    .emitted('Remove notes')
    .props({ thread: { ...thread, archivedAt: 0 }, selection: null })
    .expect(select)
    .toBeAbsent()
    .childEmit(Menu, menu, MenuEvents.Picked({ value: 'Select' }))
    .childEmit(Menu, menu, MenuEvents.Picked({ value: 'Move' }))

  expect(scene.current.emitted).toEqual([])
})
