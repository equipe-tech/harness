import { ThreadId } from '@harness/contracts/ids'
import type { RoomChannel } from '@harness/contracts/room'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { AsyncResult } from 'effect/reactivity'
import { BrowserHost, Html } from 'effect/ui/html'

import { navigation } from '../../app-navigation.ts'
import { AppMessage, AppModel, initialModel } from '../../app-state.ts'
import { GetGitHubCli } from '../../queries/GetGitHubCli.ts'
import { defaultPreferences } from '../../settings/preferences.ts'
import { releaseBoard } from '../board-page.fixture.ts'
import { startedRename } from '../inline-rename.ts'
import { keepRowFocus } from '../row-focus.ts'
import { keepTouchDrag } from '../touch-drag.ts'

const projects = document.body.hasAttribute('data-projects')
const inbox = document.body.hasAttribute('data-inbox')
const active = document.body.hasAttribute('data-active')
const lifecycle = document.body.hasAttribute('data-lifecycle')
const grouped = document.body.hasAttribute('data-grouped')
const renaming = document.body.hasAttribute('data-renaming')
const channels = document.body.hasAttribute('data-channels')

const filed = (index: number): Partial<ThreadSummary> => {
  const at = 1_800_000_000_000 + index * 86_400_000
  const revision = String(index)

  if (index < 120) {
    return { status: 'Done', lifecycle: { state: 'Completed', at, revision, reason: 'Inactivity' } }
  }

  return {
    status: index === 120 ? 'Running' : 'Done',
    lifecycle: { state: 'Snoozed', at, revision, ...(index !== 239 && { until: at + 60_000 }) },
  }
}

const release = { id: 'release', name: 'Release' }

const members: ReadonlyArray<Partial<ThreadSummary>> = grouped
  ? [
      { status: 'Running', group: release },
      { pinnedAt: 1, group: release },
    ]
  : []

const team = (index: number) => ({ id: `team-${index}`, name: `Team ${index}` })

const placed = (index: number): Partial<ThreadSummary> | undefined => {
  if (channels) {
    return { group: team(Math.floor(index / 2)) }
  }

  return renaming && index === 119 ? { starting: true } : members[index]
}

const rooms = Array.from({ length: 120 }, (_, index): typeof RoomChannel.Type => ({
  project: '/work',
  group: team(index).id,
  board: { ...releaseBoard, attention: index % 3 === 0 ? [{ reason: 'Stopped' }] : [] },
}))

const threads = Array.from({ length: 360 }, (_, index): ThreadSummary => ({
  id: ThreadId.make(`entry-${index}`),
  title: `Task ${index}`,
  project: projects ? `/project/${index}` : '/work',
  projectName: projects ? `Project ${index}` : 'Work',
  provider: 'Codex',
  status: inbox || (active && index % 3 === 0) ? 'Done' : 'Idle',
  lastActivityAt: inbox ? index : null,
  ...(lifecycle && filed(index)),
  ...placed(index),
  ...(index >= 240 && { archivedAt: index }),
}))

const queries = {
  workspace: AsyncResult.success({ threads, preview: projects, ...(channels && { rooms }) }),
  thread: AsyncResult.initial(),
  projects: AsyncResult.initial(),
}

const menus = (message: typeof AppMessage.Type) => ({
  ...(message._tag === 'ChangedGroupMenu' && {
    groupMenu: message.open ? { key: message.key, context: message.context } : null,
  }),
  ...(message._tag === 'ChangedProjectOptions' && {
    projectOptions: message.open ? { key: message.project, context: message.context } : null,
  }),
  ...(message._tag === 'ChangedViewMenu' && { viewMenu: message.open }),
  ...(message._tag === 'ShowedMoreCompleted' && { completedShown: 20 }),
})

const Fixture = Html.component({
  name: 'SidebarFixture',
  model: AppModel,
  message: AppMessage,
}).make({
  init: () => ({
    ...initialModel(defaultPreferences, null, {}),
    selected: ThreadId.make('entry-120'),
    panelOpen: true,
    threadRename: renaming
      ? { ...startedRename('entry-120', 'Task 120'), error: 'Unavailable' as const }
      : null,
  }),
  update: ($, message) => {
    switch (message._tag) {
      case 'OpenedInbox':
        return $.evolve({ view: 'Inbox' })
      case 'SwitchedView':
        return $.evolve({ view: message.view, viewMenu: false })
      case 'ToggledProject':
        return $.evolve({ collapsed: (current) => (current.length === 0 ? [message.project] : []) })
      case 'PickedThread':
        return $.evolve({ selected: message.id })
      case 'ChangedThreadMenu':
        return $.evolve({
          threadMenu: message.open
            ? {
                id: message.id,
                context: message.context,
                opening: 1,
                location: { path: '/work', branch: 'main' },
              }
            : null,
        })
      case 'ChangedThreadSubmenu':
        return $.evolve({
          threadMenu: (menu) => {
            if (menu === null) {
              return null
            }

            const { submenu: _, ...closed } = menu

            return message.open ? { ...closed, submenu: message.submenu } : closed
          },
        })
      case 'ToggledShelf':
        return $.evolve({
          openShelves: (open) =>
            open.includes(message.shelf)
              ? open.filter((shelf) => shelf !== message.shelf)
              : [...open, message.shelf],
        })
      default:
        return $.evolve(menus(message))
    }
  },
  view: (h, model) => h.div.class('shell').children(navigation(h, queries, model)),
})

keepRowFocus(document.body)

keepTouchDrag(document.body)

BrowserHost.mount(Fixture, {}, document.body).pipe(
  Layer.provide([FetchHttpClient.layer, GetGitHubCli.toLayer(() => Effect.never)]),
  Layer.launch,
  Effect.runFork,
)
