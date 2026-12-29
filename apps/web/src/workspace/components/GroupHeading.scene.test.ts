import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'

import { projectGroups } from '../sidebar-order.ts'
import { groupHeading } from './GroupHeading.ts'

const running: ThreadSummary = {
  id: ThreadId.make('build'),
  title: 'Build',
  project: '/work',
  projectName: 'Work',
  group: { id: 'api', name: 'Release', icon: 'bolt' },
  provider: 'Codex',
  status: 'Running',
  lastActivityAt: null,
}

const failure: ThreadSummary = {
  ...running,
  id: ThreadId.make('lint'),
  title: 'Lint',
  pinnedAt: 0,
  status: 'Failed',
  unseenFailure: true,
  alert: { kind: 'Failed', sequence: 5, reason: 'InvalidRequest', paused: false },
}

const seen = { ...failure, unseenFailure: false }
const key = '["/work","api"]'

const Heading = Html.component({
  name: 'GroupHeadingScene',
  props: Schema.Struct({
    members: Schema.Array(ThreadSummary),
    collapsed: Schema.Boolean,
    preview: Schema.Boolean,
  }),
  model: Schema.Struct({}),
  message: Schema.String,
  events: Schema.String,
}).make({
  init: () => ({}),
  update: ($, message) => $.emit(message),
  view: (h) => {
    const { members, preview, collapsed } = h.props
    const section = projectGroups(members, preview, collapsed ? [key] : [])[1]

    if (!section) {
      throw new Error('Missing group')
    }

    return groupHeading(
      h,
      section,
      { key: section.key, context: false },
      {
        toggle: 'Toggle',
        pick: (id) => `Pick ${id}`,
        menu: preview ? false : (open) => (open ? 'Open' : 'Close'),
        action: (value) => value,
        newChat: true,
      },
    )
  },
})

const button = (name: RegExp) => HtmlLocator.role('button', { name })

test('opens the highest priority hidden member and falls back to running only after attention clears', () => {
  const waiting: ThreadSummary = {
    ...running,
    id: ThreadId.make('deploy'),
    title: 'Deploy',
    status: 'Waiting',
  }

  const unread: ThreadSummary = {
    ...running,
    id: ThreadId.make('review'),
    title: 'Review',
    status: 'Done',
  }

  HtmlScene.start(Heading, {
    members: [running, unread, failure, waiting],
    collapsed: true,
    preview: false,
  })
    .click(button(/Open Deploy.*Waiting.*attention: 3.*Running: 1/u))
    .emitted('Pick deploy')
    .props((props) => ({ ...props, members: [running, unread, failure] }))
    .click(button(/Open Lint.*Failed/u))
    .emitted('Pick lint')
    .props((props) => ({ ...props, members: [running, unread, seen] }))
    .click(button(/Open Review.*Unread/u))
    .emitted('Pick review')
    .props((props) => ({ ...props, members: [running, seen] }))
    .click(button(/Open Build.*Running/u))
    .emitted('Pick build')
    .props((props) => ({ ...props, members: [seen] }))
    .expect(button(/^Open /u))
    .toBeAbsent()
})

test('starts a chat in the group from its heading with or without a thread to open', () => {
  const newChat = button(/^New chat in Release$/u)

  HtmlScene.start(Heading, { members: [running], collapsed: true, preview: false })
    .click(newChat)
    .emitted('New')
    .props((props) => ({ ...props, members: [seen] }))
    .click(newChat)
    .emitted('New')
})

test('identifies the drop destination and distinguishes pinned members above from collapsed members', () => {
  const expanded = button(/^Release, 2 threads, 1 pinned above$/u)
  const collapsed = button(/^Release, 2 threads, 1 pinned$/u)
  const options = button(/Group options for Release/u)

  HtmlScene.start(Heading, {
    members: [running, failure],
    collapsed: false,
    preview: false,
  })
    .expect(options)
    .toExist()
    .expect(expanded)
    .toHaveAttribute('data-drop-project', '/work')
    .expect(expanded)
    .toHaveAttribute('data-drop-group', 'api')
    .click(expanded)
    .emitted('Toggle')
    .props((props) => ({ ...props, collapsed: true, preview: true }))
    .expect(collapsed)
    .toHaveAttribute('aria-expanded', 'false')
    .expect(options)
    .toBeAbsent()
    .click(button(/Open Lint/u))
    .emitted('Pick lint')
})

test('updates available group actions when a pinned failure is read and other members leave', () => {
  const menu = `group-options-${key}`
  const markRead = HtmlLocator.role('menuitem', { name: 'Mark group as read' })
  const markUnread = HtmlLocator.role('menuitem', { name: 'Mark group as unread' })

  HtmlScene.start(Heading, {
    members: [running, failure],
    collapsed: true,
    preview: false,
  })
    .childEmit(Menu, menu, MenuEvents.Picked({ value: 'Pin' }))
    .emitted('Pin')
    .childEmit(Menu, menu, MenuEvents.Picked({ value: 'Unpin' }))
    .emitted('Unpin')
    .expect(markUnread)
    .toBeAbsent()
    .expect(markRead)
    .toExist()
    .childEmit(Menu, menu, MenuEvents.Picked({ value: 'MarkRead' }))
    .emitted('MarkRead')
    .props((props) => ({ ...props, members: [seen] }))
    .expect(HtmlLocator.role('menuitem', { name: 'Pin threads' }))
    .toBeAbsent()
    .expect(markRead)
    .toBeAbsent()
    .expect(markUnread)
    .toExist()
    .childEmit(Menu, menu, MenuEvents.Picked({ value: 'MarkUnread' }))
    .emitted('MarkUnread')
})
