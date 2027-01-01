import type { RoomSummary } from '@harness/contracts/room'
import type { ThreadAlertPreview, ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Array as Arr, Clock, Schedule, Stream } from 'effect'
import type { View } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { badgeClass } from '#components/Badge'
import { buttonClass } from '#components/Button'
import { describedHint, namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'
import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import { projectHeading } from '../../projects/components/ProjectHeading.ts'
import type { ProjectSource } from '../../projects/project-sources.ts'
import { archivingCount } from '../bulk-threads.ts'
import type { BulkRun } from '../bulk-threads.ts'
import { outdatedMark } from '../environments.ts'
import type { KeptResult } from '../inbox.ts'
import type { InlineRename } from '../inline-rename.ts'
import type { HeadingMenu } from '../sidebar-groups.ts'
import {
  attentionQueue,
  inboxCount,
  projectGroups,
  sidebarLists,
  sidebarShelves,
  startableGroups,
  statusGroups,
} from '../sidebar-order.ts'
import { selectableThread } from '../sidebar-selection.ts'
import { isListView } from '../sidebar-views.ts'
import type { SidebarShelf, SidebarView } from '../sidebar-views.ts'
import { neighborSides } from '../thread-placement.ts'
import { groupHeading } from './GroupHeading.ts'
import { inboxQueue } from './Inbox.ts'
import { roomEntry } from './RoomOpener.ts'
import { sidebarDrag } from './SidebarDrag.ts'
import type { SidebarDrop } from './SidebarDrag.ts'
import { sidebarHeading } from './SidebarHeading.ts'
import { sidebarList } from './SidebarList.ts'
import { noProjectThreads } from './SidebarProjectsEmpty.ts'
import { shelfGroups } from './SidebarShelves.ts'
import { archiveNotice } from './ThreadArchive.ts'
import type { ArchiveNotice } from './ThreadArchive.ts'
import type { ThreadRowActions, ThreadRowState } from './ThreadRow.ts'

export const WorkspaceSidebar = Html.ref('WorkspaceSidebar', 'aside')

const iconButton = buttonClass({ variant: 'ghost', size: 'sm', iconOnly: true })

export const sidebarTime = Stream.fromEffect(Clock.currentTimeMillis).pipe(
  Stream.repeat(Schedule.spaced('2 seconds')),
)

type SidebarState = ThreadRowState & {
  readonly roomOrigin?: string | null
  readonly groupMenu?: HeadingMenu | null
  readonly view: SidebarView
  readonly listView: SidebarView
  readonly viewMenu: boolean
  readonly openShelves: ReadonlyArray<SidebarShelf>
  readonly completedShown: number
  readonly inboxOpen: boolean
  readonly keptResult: KeptResult | null
  readonly previews: ReadonlyArray<ThreadAlertPreview>
  readonly reconnecting: boolean
  readonly collapsed: ReadonlyArray<string>
  readonly panelOpen: boolean
  readonly projectMenu: boolean
  readonly noProjects: boolean
  readonly projectOptions: HeadingMenu | null
  readonly projectRename: InlineRename | null
  readonly archiveNotice: ArchiveNotice | null
  readonly bulkRuns: ReadonlyArray<BulkRun>
}

type Actions<M> = ThreadRowActions<M> & {
  readonly openedRoom?: (room: RoomSummary) => M
  readonly droppedThreads?: (payload: SidebarDrop) => M
  readonly changedGroupMenu?: (key: string, open: boolean, context: boolean) => M
  readonly switchedView: (view: SidebarView) => M
  readonly changedViewMenu: (open: boolean) => M
  readonly toggledShelf: (shelf: SidebarShelf) => M
  readonly showedMoreCompleted: M
  readonly openedInbox: M
  readonly closedInbox: M
  readonly toggledProject: (project: string) => M
  readonly toggledPalette: M
  readonly closedSidebar: M
  readonly startedChat: M | false
  readonly openedSettings: M
  readonly openedServerSettings: M | false
  readonly changedProjectMenu: (open: boolean) => M
  readonly pickedProjectSource: ((source: ProjectSource) => M) | false
  readonly preparedRepository?: M
  readonly startedProjectChat: ((project: string) => M) | false
  readonly changedProjectOptions: (project: string, open: boolean, context: boolean) => M
  readonly startedProjectRename: ((project: string, name: string) => M) | false
  readonly openedProjectSettings: ((project: string) => M) | false
  readonly editedProjectName: (name: string) => M
  readonly submittedProjectName: M
  readonly cancelledProjectRename: M
  readonly requestedArchiveUndo: M
}

type SidebarControls<M> = {
  readonly selection?: View.Content<M, never> | undefined
  readonly panel?: View.Content<M, never> | undefined
  readonly notice?: View.Content<M, never> | undefined
  readonly environments?:
    | {
        readonly before: View.Input<M, never>
        readonly active: View.Input<M, never>
        readonly after: View.Input<M, never>
      }
    | undefined
}

const glyphBadge = badgeClass({ size: 'sm', glyph: true })

const shortcut = <M>(h: Html.H<M>, name: 'New chat' | 'Search', enabled: false | M) => {
  const search = name === 'Search'

  const button = h.button
    .class('shortcut')
    .attr('type', 'button')
    .disabled(enabled === false)

  return (
    enabled === false
      ? button.attrs(describedHint('This workspace is read-only'))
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

const inboxShortcut = <M>(
  h: Html.H<M>,
  live: ReadonlyArray<ThreadSummary>,
  { view, inboxOpen }: SidebarState,
  { openedInbox, closedInbox }: Actions<M>,
) => {
  const count = inboxCount(live, null)
  const shown = inboxOpen || view === 'Inbox'

  return h.button
    .class('shortcut')
    .attrs({ type: 'button', 'aria-pressed': `${shown}` })
    .on('click', inboxOpen ? closedInbox : openedInbox)
    .children(
      icon(h, 'inbox'),
      h.span.class('shortcut-label').children('Inbox'),
      count > 0 && h.span.class(glyphBadge).children(String(count)),
    )
}

const projectHeadingActions = <M>(actions: Actions<M>, project: string, name: string) => ({
  toggled: actions.toggledProject(project),
  startedChat: actions.startedProjectChat !== false && actions.startedProjectChat(project),
  changedMenu: (open: boolean, context: boolean) =>
    actions.changedProjectOptions(project, open, context),
  startedRename:
    actions.startedProjectRename !== false && actions.startedProjectRename(project, name),
  openedSettings: actions.openedProjectSettings !== false && actions.openedProjectSettings(project),
  editedName: actions.editedProjectName,
  submittedName: actions.submittedProjectName,
  cancelledRename: actions.cancelledProjectRename,
})

type Sections = ReturnType<typeof projectGroups>

type Lists = ReturnType<typeof sidebarLists>

const projectSections = (live: Lists['live'], preview: boolean, state: SidebarState) =>
  state.view === 'Threads' ? projectGroups(live, preview, state.collapsed, state.selected) : []

const noKeys: ReadonlySet<string> = new Set()

const dragProjects = (groups: Sections, rename: InlineRename | null) => {
  const targets = new Set<string>()

  for (const section of groups) {
    const targetsNeeded = section.groupId === null ? 2 : 1

    if (Arr.countBy(section.members, selectableThread) >= targetsNeeded) {
      targets.add(section.project)
    }
  }

  const available = new Set<string>()

  for (const { project, threads } of groups) {
    if (
      targets.has(project) &&
      threads.some((row) => row.id !== rename?.target && selectableThread(row))
    ) {
      available.add(project)
    }
  }

  return available
}

type Shelves<M> = ReturnType<typeof shelfGroups<M>>

const groupRoom = <M>(
  rooms: Workspace['rooms'],
  target: RoomSummary,
  state: SidebarState,
  actions: Actions<M>,
) => {
  const entry = roomEntry(rooms, target)

  return entry && actions.openedRoom && (entry.on || actions.changesRooms !== false)
    ? { ...entry, open: actions.openedRoom(target), origin: state.roomOrigin === entry.key }
    : undefined
}

const projects = <M>(
  h: Html.H<M>,
  groups: Sections,
  state: SidebarState,
  actions: Actions<M>,
  lists: Lists,
  rooms: Workspace['rooms'],
): View.Input<M> => {
  const shelves = shelfGroups(h, sidebarShelves(lists, state), actions)

  if (groups.length + shelves.length === 0) {
    return noProjectThreads(h, state, actions)
  }

  const startable = actions.pickedGroupAction ? startableGroups(lists) : noKeys

  const list = sidebarList(
    h,
    {
      kind: 'projects',
      groups: [
        ...groups.map((section) => {
          const { key, name, count, collapsed, groupId, threads, project } = section
          const toggle = actions.toggledProject(key)
          const menu = actions.changedGroupMenu
          const picked = actions.pickedGroupAction
          const groupMenu = state.groupMenu?.key === key ? state.groupMenu : null

          return {
            key,
            threads,
            heading: () =>
              groupId !== null
                ? groupHeading(h, section, groupMenu, {
                    toggle,
                    pick: actions.pickedThread,
                    menu: menu && picked ? (open, context) => menu(key, open, context) : false,
                    action: (action, ids) =>
                      picked ? picked(project, groupId, action, ids) : toggle,
                    completed: groupMenu === null ? [] : lists.completed,
                    newChat: startable.has(key),
                    disabled: actions.groupingDisabled,
                    room: groupRoom(rooms, { project, group: groupId }, state, actions),
                  })
                : projectHeading(
                    h,
                    {
                      project: key,
                      name,
                      collapsed,
                      count,
                      menu: state.projectOptions?.key === key ? state.projectOptions : null,
                      rename: state.projectRename?.target === key ? state.projectRename : null,
                    },
                    projectHeadingActions(actions, key, name),
                  ),
          }
        }),
        ...shelves,
      ],
    },
    state,
    actions,
  )

  return [groups.length === 0 && noProjectThreads(h, state, actions), list]
}

const activity = <M>(
  h: Html.H<M>,
  threads: ReadonlyArray<ThreadSummary>,
  state: SidebarState,
  actions: Actions<M>,
  shelves: Shelves<M> = [],
): View.Input<M> => {
  const groups = statusGroups(threads).map(({ status, threads: members }) => ({
    key: status,
    threads: members,
    heading: () =>
      h.h2
        .class('activity-heading')
        .children(
          threadStatus(h, status),
          h.span(threadStatusLabel[status]),
          h.span.class('sidebar-count').children(String(members.length)),
        ),
  }))

  return [
    groups.length === 0 && h.p.class('search-empty').children('No active threads.'),
    groups.length + shelves.length > 0 &&
      sidebarList(h, { kind: 'activity', groups: [...groups, ...shelves] }, state, actions),
  ]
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
        ? sidebarList(h, { kind: 'flat', threads }, state, actions)
        : h.p.class('search-empty').children('No archived threads.'),
    )

const listControls = <M>(
  h: Html.H<M>,
  state: SidebarState,
  actions: Actions<M>,
  { selection, panel }: SidebarControls<M> = {},
) => {
  const replaced = selection !== undefined && isListView(state.view)

  return [!replaced && sidebarHeading(h, state, actions), selection, panel]
}

const reconnection = <M>(h: Html.H<M>, reconnecting: boolean, opened: M | false) => [
  h.span
    .class('visually-hidden')
    .attrs({ role: 'status', 'aria-live': 'polite' })
    .children(reconnecting ? 'Reconnecting' : ''),
  reconnecting &&
    opened !== false &&
    h.button
      .class(iconButton, 'sidebar-reconnecting')
      .attrs({
        type: 'button',
        'aria-label': 'Reconnecting - Open Server settings',
        ...describedHint('Reconnecting'),
      })
      .on('click', opened)
      .children(icon(h, 'server')),
]

const environmentPlaces = <M>(
  environments: SidebarControls<M>['environments'],
  listed: boolean,
) => {
  if (environments === undefined) {
    return { before: undefined, active: undefined, after: undefined, marker: undefined }
  }

  const { before, active, after } = environments

  return {
    before: listed && before,
    active,
    after: listed && after,
    marker: '',
  }
}

export const sidebar = <M, R, U>(
  h: Html.H<M>,
  shown: Workspace,
  state: SidebarState,
  actions: Actions<M>,
  usage: View.Content<M, R>,
  update: View.Input<M, U>,
  controls?: SidebarControls<M>,
) => {
  const lists = sidebarLists(shown, state.archives)
  const { live, archived, completed } = lists

  const groups = projectSections(live, shown.preview, state)
  const places = environmentPlaces(controls?.environments, isListView(state.view))

  const draggable = actions.droppedThreads ? dragProjects(groups, state.threadRename) : noKeys

  const views = {
    Threads: () =>
      projects(
        h,
        groups,
        {
          ...state,
          completed,
          dragProjects: draggable,
          neighbors: (thread) => neighborSides(groups, thread),
        },
        actions,
        lists,
        shown.rooms,
      ),
    Activity: () =>
      activity(
        h,
        live,
        { ...state, completed },
        actions,
        shelfGroups(h, sidebarShelves(lists, state), actions),
      ),
    Inbox: () =>
      inboxQueue(h, attentionQueue(live, state.keptResult), state.previews, state, actions),
    Archived: () => archivedList(h, archived, state, actions),
  }

  const aside =
    actions.droppedThreads && draggable.size > 0
      ? h.aside.onMount(sidebarDrag(live, state.selection ?? null, actions.droppedThreads))
      : h.aside

  return aside
    .ref(WorkspaceSidebar)
    .class(state.panelOpen ? 'sidebar sidebar-open' : 'sidebar')
    .attrs({
      id: 'workspace-sidebar',
      tabindex: '-1',
      'aria-label': 'Workspace',
      'data-environments': places.marker,
      'data-outdated': outdatedMark(state.outdated),
    })
    .children(
      h.div
        .class('shortcuts')
        .children(
          shortcut(h, 'New chat', actions.startedChat),
          shortcut(h, 'Search', actions.toggledPalette),
          inboxShortcut(h, live, state, actions),
        ),
      h.button
        .class('close-sidebar')
        .attrs({ type: 'button', ...namedHint('Close workspace sidebar') })
        .on('click', actions.closedSidebar)
        .children(icon(h, 'close')),
      places.before,
      places.active,
      listControls(h, state, actions, controls),
      views[state.view](),
      places.after,
      h.div.class('sidebar-footer').children(
        controls?.notice,
        archiveNotice(
          h,
          { archiving: archivingCount(state.bulkRuns), notice: state.archiveNotice },
          actions.requestedArchiveUndo,
        ),
        h.div
          .class('sidebar-tools')
          .attr('data-reconnecting', state.reconnecting ? '' : undefined)
          .children(
            usage,
            h.div
              .class('sidebar-controls')
              .children(
                reconnection(h, state.reconnecting, actions.openedServerSettings),
                update,
                h.button
                  .class(iconButton)
                  .attrs({ type: 'button', 'aria-label': 'Settings' })
                  .on('click', actions.openedSettings)
                  .children(icon(h, 'sliders')),
              ),
          ),
      ),
    )
}
