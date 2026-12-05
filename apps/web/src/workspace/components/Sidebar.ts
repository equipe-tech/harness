import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { icon, providerIcon } from '#components/Icon'

export const SidebarView = Schema.Literals(['Threads', 'Activity'])

export type SidebarView = typeof SidebarView.Type

type SidebarState = {
  readonly view: SidebarView
  readonly selected: ThreadId | null
  readonly collapsed: ReadonlyArray<string>
  readonly search: string | null
  readonly panelOpen: boolean
}

type Actions<M> = {
  readonly pickedThread: (id: ThreadId) => M
  readonly switchedView: (view: SidebarView) => M
  readonly toggledProject: (project: string) => M
  readonly changedSearch: (search: string) => M
  readonly toggledSearch: M
  readonly closedSidebar: M
  readonly startedChat: M | false
}

const statusLabel = {
  Waiting: 'Waiting for you',
  Running: 'Running',
  Failed: 'Failed',
  Done: 'Done',
  Idle: 'Idle',
}

const statuses: ReadonlyArray<ThreadSummary['status']> = [
  'Waiting',
  'Running',
  'Failed',
  'Done',
  'Idle',
]

const activityAge = (timestamp: number) => {
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))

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

const dot = <M>(h: Html.H<M>, status: ThreadSummary['status']) =>
  h.span.class(`status-dot status-${status.toLowerCase()}`).attr('aria-hidden', 'true')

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
    h.span(name),
    h.span
      .class('keys')
      .attr('aria-hidden', 'true')
      .children(h.kbd(icon(h, 'command')), h.kbd(search ? 'K' : 'N')),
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
          title: `${thread.title} (${thread.projectName}, ${statusLabel[thread.status]})`,
        })
        .on('click', actions.pickedThread(thread.id))
        .children(
          tree && h.span.class('tree-branch').attr('aria-hidden', 'true'),
          providerIcon(h, thread.provider),
          h.span.class('thread-title').children(thread.title),
          thread.lastActivityAt !== null &&
            h.span.class('row-age').children(activityAge(thread.lastActivityAt)),
          tree && thread.status !== 'Done' && thread.status !== 'Idle' && dot(h, thread.status),
          !tree && avatar(h, thread),
        ),
    )

const projects = <M>(
  h: Html.H<M>,
  workspace: Workspace,
  state: SidebarState,
  actions: Actions<M>,
) => {
  const groups = Map.groupBy(workspace.threads, (thread) => thread.project)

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
      const label = statusLabel[key]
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
              dot(h, key),
              h.span(label),
              h.span.class('sidebar-count').children(String(threads.length)),
            ),
          h.ul(threads.map((thread) => threadRow(h, thread, state, actions, false))),
        )
    }),
  )
}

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
  workspace: Workspace,
  state: SidebarState,
  actions: Actions<M>,
) => {
  const waiting = workspace.threads.filter((thread) => thread.status === 'Waiting').length
  const filters: ReadonlyArray<SidebarView> = ['Threads', 'Activity']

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
                  h.span.class('sidebar-count').children(String(waiting)),
              ),
          ),
        ),
      state.search === null
        ? state.view === 'Threads'
          ? projects(h, workspace, state, actions)
          : activity(h, workspace, state, actions)
        : search(h, workspace, state, actions, state.search),
    )
}
