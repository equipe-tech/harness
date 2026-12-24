import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'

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
  hoveredThread: () => 'Hover',
  archivedThread: false,
  unarchivedThread: false,
  deletedThread: false,
  changedThreadMenu: () => 'Menu',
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
        sidebarNow: null,
        threadMenu: null,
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
const menu = 'thread-menu-notes'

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
    .childEmit(Menu, menu, MenuEvents.Picked({ value: 'Move' }))
    .emitted('Move notes')
    .childEmit(Menu, menu, MenuEvents.Picked({ value: 'Remove' }))
    .emitted('Remove notes')
    .props({ thread: { ...thread, archivedAt: 0 }, selection: null })
    .expect(select)
    .toBeAbsent()
    .childEmit(Menu, menu, MenuEvents.Picked({ value: 'Select' }))
    .childEmit(Menu, menu, MenuEvents.Picked({ value: 'Move' }))

  expect(scene.current.emitted).toEqual([])
})
