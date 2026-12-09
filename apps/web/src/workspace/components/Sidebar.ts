import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, Schedule, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { badgeClass } from '#components/Badge'
import { buttonClass } from '#components/Button'
import { icon, providerIcon } from '#components/Icon'
import { inputClass } from '#components/Input'
import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import { sourceButtons, sourcesMenu } from '../../projects/project-sources.ts'
import type { ProjectSource } from '../../projects/project-sources.ts'

export const SidebarView = Schema.Literals(['Threads', 'Activity', 'Archived'])

export type SidebarView = typeof SidebarView.Type

export const sidebarTime = Stream.fromEffect(Clock.currentTimeMillis).pipe(
  Stream.repeat(Schedule.spaced('2 seconds')),
)

type SidebarState = {
  readonly view: SidebarView
  readonly sidebarNow: number | null
  readonly selected: ThreadId | null
  readonly collapsed: ReadonlyArray<string>
  readonly search: string | null
  readonly panelOpen: boolean
  readonly projectMenu: boolean
  readonly noProjects: boolean
}

type Actions<M> = {
  readonly pickedThread: (id: ThreadId) => M
  readonly switchedView: (view: SidebarView) => M
  readonly toggledProject: (project: string) => M
  readonly changedSearch: (search: string) => M
  readonly toggledSearch: M
  readonly closedSidebar: M
  readonly startedChat: M | false
  readonly archivedThread: ((id: ThreadId) => M) | false
  readonly unarchivedThread: ((id: ThreadId) => M) | false
  readonly openedSettings: M
  readonly changedProjectMenu: (open: boolean) => M
  readonly pickedProjectSource: ((source: ProjectSource) => M) | false
}

const glyphBadge = badgeClass({ size: 'sm', glyph: true })

const statuses: ReadonlyArray<ThreadSummary['status']> = [
  'Waiting',
  'Running',
  'Failed',
  'Done',
  'Idle',
]

export const isWorker = (thread: ThreadSummary) => thread.coordinator !== undefined

export const isArchived = (thread: ThreadSummary) => thread.archivedAt !== undefined

export const activityAge = (timestamp: number, now: number) => {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000))

  if (seconds < 60) {
    return `${seconds}s`
  }

  const minutes = Math.floor(seconds / 60)

  if (minutes < 60) {
    return `${minutes}m`
  }

  const hours = Math.floor(minutes / 60)

  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`
}

const rowAge = <M>(h: Html.H<M>, thread: ThreadSummary, now: number | null) =>
  thread.lastActivityAt !== null &&
  now !== null &&
  h.span.class('row-age').children(activityAge(thread.lastActivityAt, now))

const avatar = <M>(h: Html.H<M>, thread: ThreadSummary) =>
  h.span
    .class('avatar')
    .attr('aria-hidden', 'true')
    .children(thread.projectName.slice(0, 1).toUpperCase())

const shortcut = <M>(h: Html.H<M>, name: 'New chat' | 'Search', enabled: false | M) => {
  const search = name === 'Search'

  const button = h.button
    .class('shortcut')
    .attr('type', 'button')
    .disabled(enabled === false)

  return (
    enabled === false
      ? button.attr('title', 'This workspace is read-only')
      : button.on('click', enabled)
  ).children(
    icon(h, search ? 'search' : 'newChat'),
    h.span.class('shortcut-label').children(name),
    h.span
      .class('keys')
      .attr('aria-hidden', 'true')
      .children(
        h.kbd.class(glyphBadge).children(icon(h, 'command')),
        h.kbd.class(glyphBadge).children(search ? 'K' : 'N'),
      ),
  )
}

const openRun = (thread: ThreadSummary) =>
  thread.status === 'Running' || thread.status === 'Waiting'

const rowAction = <M>(h: Html.H<M>, thread: ThreadSummary, actions: Actions<M>) => {
  const archived = isArchived(thread)
  const change = archived ? actions.unarchivedThread : actions.archivedThread

  if (change === false || (!archived && openRun(thread))) {
    return null
  }

  const label = archived ? 'Unarchive thread' : 'Archive thread'

  return h.span.class('row-actions').children(
    h.button
      .class(`row-action ${buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })}`)
      .attrs({
        type: 'button',
        'aria-label': `${archived ? 'Unarchive' : 'Archive'} ${thread.title}`,
        title: label,
      })
      .on('click', change(thread.id))
      .children(icon(h, archived ? 'unarchive' : 'archive')),
  )
}

const threadRow = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  state: SidebarState,
  actions: Actions<M>,
  tree: boolean,
) =>
  h.li
    .key(thread.id)
    .class(tree ? 'tree-row' : 'activity-row')
    .children(
      h.button
        .class('thread-row')
        .attrs({
          type: 'button',
          'aria-current': state.selected === thread.id ? 'true' : 'false',
          'data-status': thread.status,
          title: `${thread.title} (${thread.projectName}, ${threadStatusLabel[thread.status]})`,
        })
        .on('click', actions.pickedThread(thread.id))
        .children(
          tree && h.span.class('tree-branch').attr('aria-hidden', 'true'),
          providerIcon(h, thread.provider),
          h.span.class('thread-title').children(thread.title),
          ...(tree
            ? [
                thread.status === 'Idle'
                  ? rowAge(h, thread, state.sidebarNow)
                  : threadStatus(h, thread.status),
              ]
            : [rowAge(h, thread, state.sidebarNow), avatar(h, thread)]),
        ),
      rowAction(h, thread, actions),
    )

const projects = <M>(
  h: Html.H<M>,
  workspace: Workspace,
  state: SidebarState,
  actions: Actions<M>,
) => {
  const groups = Map.groupBy(workspace.threads, (thread) => thread.project)

  if (groups.size === 0) {
    return h.div
      .class('sidebar-empty')
      .children(
        h.p
          .class('sidebar-empty-title')
          .children(state.noProjects ? 'No projects yet' : 'No threads yet'),
        h.p
          .class('sidebar-empty-detail')
          .children(
            state.noProjects
              ? 'A project is a folder on this machine that agents work in.'
              : 'Start a chat in a project, or add another one.',
          ),
        ...(actions.pickedProjectSource === false
          ? []
          : sourceButtons(h, actions.pickedProjectSource)),
      )
  }

  return h.div.class('projects').children(
    Array.from(groups, ([project, threads]) => {
      const first = threads[0]

      if (!first) {
        return null
      }

      const initiallyCollapsed = workspace.preview && project === 'atlas-api'
      const collapsed = state.collapsed.includes(project) !== initiallyCollapsed

      return h.section
        .key(project)
        .class('project')
        .children(
          h.button
            .class('project-row')
            .attrs({ type: 'button', 'aria-expanded': `${!collapsed}`, title: first.projectName })
            .on('click', actions.toggledProject(project))
            .children(
              avatar(h, first),
              h.span.class('thread-title').children(first.projectName),
              collapsed && h.span.class('sidebar-count').children(String(threads.length)),
            ),
          !collapsed && h.ul(threads.map((thread) => threadRow(h, thread, state, actions, true))),
        )
    }),
  )
}

const activity = <M>(
  h: Html.H<M>,
  workspace: Workspace,
  state: SidebarState,
  actions: Actions<M>,
) => {
  const groups = Map.groupBy(workspace.threads, (thread) => thread.status)

  return h.div.class('activity').children(
    statuses.map((key) => {
      const label = threadStatusLabel[key]
      const threads = groups.get(key) ?? []

      if (threads.length === 0) {
        return null
      }

      return h.section
        .key(key)
        .class('activity-group')
        .children(
          h.h2
            .class('activity-heading')
            .children(
              threadStatus(h, key),
              h.span(label),
              h.span.class('sidebar-count').children(String(threads.length)),
            ),
          h.ul(threads.map((thread) => threadRow(h, thread, state, actions, false))),
        )
    }),
  )
}

const archivedList = <M>(
  h: Html.H<M>,
  threads: ReadonlyArray<ThreadSummary>,
  state: SidebarState,
  actions: Actions<M>,
) =>
  h.div
    .class('activity')
    .children(
      threads.length > 0
        ? h.ul(threads.map((thread) => threadRow(h, thread, state, actions, false)))
        : h.p.class('search-empty').children('No archived threads.'),
    )

const FocusThreadSearch = Mount.make('FocusThreadSearch', {}, (input: HTMLInputElement) =>
  Effect.sync(() => {
    input.focus()

    return Component.noop
  }),
)

const search = <M>(
  h: Html.H<M>,
  workspace: Workspace,
  state: SidebarState,
  actions: Actions<M>,
  value: string,
) => {
  const query = value.trim().toLowerCase()

  const threads = workspace.threads.filter((thread) =>
    `${thread.title} ${thread.projectName}`.toLowerCase().includes(query),
  )

  return h.div.class('sidebar-search').children(
    h.input
      .class(inputClass({ size: 'sm' }))
      .attrs({
        type: 'search',
        'aria-label': 'Search threads',
        placeholder: 'Search threads',
      })
      .onMount(FocusThreadSearch({}))
      .value(value)
      .on('input', ({ value: searchText }) => actions.changedSearch(searchText)),
    threads.length > 0
      ? h.ul(threads.map((thread) => threadRow(h, thread, state, actions, false)))
      : h.p.class('search-empty').children('No matching threads.'),
  )
}

export const sidebar = <M>(
  h: Html.H<M>,
  { threads, preview }: Workspace,
  state: SidebarState,
  actions: Actions<M>,
) => {
  const coordinators = threads.filter((thread) => !isWorker(thread))
  const workspace = { threads: coordinators.filter((thread) => !isArchived(thread)), preview }
  const waiting = workspace.threads.filter((thread) => thread.status === 'Waiting').length
  const filters: ReadonlyArray<SidebarView> = ['Threads', 'Activity', 'Archived']

  const archived = coordinators
    .filter(isArchived)
    .toSorted((left, right) => (right.archivedAt ?? 0) - (left.archivedAt ?? 0))

  const views = {
    Threads: () => projects(h, workspace, state, actions),
    Activity: () => activity(h, workspace, state, actions),
    Archived: () => archivedList(h, archived, state, actions),
  }

  return h.aside
    .class(state.panelOpen ? 'sidebar sidebar-open' : 'sidebar')
    .attrs({ id: 'workspace-sidebar', 'aria-label': 'Workspace' })
    .children(
      h.div
        .class('shortcuts')
        .children(
          shortcut(h, 'New chat', actions.startedChat),
          shortcut(h, 'Search', actions.toggledSearch),
        ),
      h.button
        .class('close-sidebar')
        .attrs({ type: 'button', 'aria-label': 'Close workspace sidebar' })
        .on('click', actions.closedSidebar)
        .children(icon(h, 'close')),
      h.nav
        .class('views')
        .attr('aria-label', 'Thread views')
        .children(
          filters.map((view) =>
            h.button
              .key(view)
              .attrs({
                type: 'button',
                'aria-pressed': `${view === state.view && state.search === null}`,
              })
              .on('click', actions.switchedView(view))
              .children(
                view,
                view === 'Activity' &&
                  waiting > 0 &&
                  h.span.class(glyphBadge).children(String(waiting)),
              ),
          ),
          actions.pickedProjectSource !== false &&
            sourcesMenu(h, {
              key: 'sidebar-project-sources',
              open: state.projectMenu,
              changedOpen: actions.changedProjectMenu,
              picked: actions.pickedProjectSource,
            }),
        ),
      state.search === null
        ? views[state.view]()
        : search(h, workspace, state, actions, state.search),
      h.div
        .class('sidebar-footer')
        .children(
          h.button
            .class('shortcut')
            .attr('type', 'button')
            .on('click', actions.openedSettings)
            .children(icon(h, 'sliders'), h.span.class('shortcut-label').children('Settings')),
        ),
    )
}
