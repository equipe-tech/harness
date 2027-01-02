import type {
  ProjectSummary,
  ThreadSummary,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import { Function } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { HtmlCommand } from 'effect/ui/html'
import { ListNavigation } from 'effect/ui/kit'

import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import type { FoundMessagesResult } from './app-message-queries.ts'
import { commandEntries, shownThread } from './app-palette-commands.ts'
import { liveSidebar, selectedId } from './app-queries.ts'
import { hiddenSettings } from './app-settings.ts'
import type { AppScope, H } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { shownSidebarOrder } from './app-thread-navigation.ts'
import { loadThreadLocation } from './app-thread-organization.ts'
import { settingsGroups } from './settings/settings-area.ts'
import { enteredEntry, highlightedEntry, paletteEntries } from './workspace/command-palette.ts'
import type { CommandPalette, PaletteEntry, PaletteGroup } from './workspace/command-palette.ts'
import { commandPalette } from './workspace/components/CommandPalette.ts'
import { messageSearchStatus, shownMessages } from './workspace/palette-messages.ts'
import { foldedText, queryWords, rankedGroups } from './workspace/palette-ranking.ts'
import { savedFoldedGroups } from './workspace/shell-layout.ts'
import { groupKey, sidebarLists } from './workspace/sidebar-order.ts'
import { shownRail } from './workspace/sidebar-rail.ts'
import { isArchived } from './workspace/thread-summary.ts'
import { closedPanel } from './workspace/worker-panel.ts'

type Message = typeof AppMessage.Type

type Entry = PaletteEntry<Message>

type PaletteScope = AppScope & {
  readonly queries: {
    readonly savedProjects: AsyncResult.AsyncResult<ReadonlyArray<ProjectSummary>, WorkspaceError>
    readonly messages: FoundMessagesResult
  }
}

const recentCount = 6

const threadEntry = Function.memoize((thread: ThreadSummary): Entry => ({
  key: `thread:${thread.id}`,
  title: thread.title,
  text: foldedText(thread.title, `${thread.projectName} ${thread.group?.name ?? ''}`),
  message: AppMessage.PickedThread({ id: thread.id }),
  thread,
}))

const listedThreads = ({ model, props, queries: { workspace, thread } }: AppScope) => {
  if (!AsyncResult.isSuccess(workspace)) {
    return { live: [], setAside: [] }
  }

  const selected = selectedId(workspace, model, props.selected) ?? null
  const shown = liveSidebar(workspace.value, thread, selected, model.threadChanges)
  const { live, completed, snoozed } = sidebarLists(shown, model.archives)

  return { live, setAside: [...completed, ...snoozed] }
}

const inOpeningOrder = (
  threads: ReadonlyArray<ThreadSummary>,
  { activity }: Pick<CommandPalette, 'activity'>,
) => {
  const activeAt = ({ id, lastActivityAt }: ThreadSummary) => activity[id] ?? lastActivityAt ?? 0

  return threads.toSorted((left, right) => activeAt(right) - activeAt(left))
}

const projectEntries = ({ queries: { workspace, savedProjects } }: PaletteScope) => {
  if (!AsyncResult.isSuccess(workspace) || workspace.value.preview) {
    return []
  }

  const names = AsyncResult.isSuccess(savedProjects)
    ? savedProjects.value.map(({ path, name }) => [path, name] as const)
    : new Map(workspace.value.threads.map((row) => [row.project, row.projectName] as const))

  return Array.from(names, ([project, title]): Entry => ({
    key: `project:${project}`,
    title,
    text: foldedText(title),
    icon: 'folder',
    hint: 'New chat',
    message: AppMessage.StartedChat({ project }),
  }))
}

const settingsEntries = (model: AppModel) => {
  const hidden = hiddenSettings(model)

  return settingsGroups
    .flatMap(({ areas }) => areas)
    .filter((area) => !hidden.includes(area))
    .map((area): Entry => ({
      key: `settings:${area}`,
      title: area,
      text: foldedText(area, 'Settings'),
      icon: 'sliders',
      message: AppMessage.PickedSettingsArea({ area }),
    }))
}

const messageEntries = (
  { queries: { messages } }: PaletteScope,
  query: string,
  threads: ReadonlyArray<ThreadSummary>,
  titled: ReadonlyArray<Entry>,
) => {
  const listed = new Map(threads.map((thread) => [thread.id, thread]))
  const titles = new Map(titled.flatMap(({ thread, text }) => (thread ? [[thread.id, text]] : [])))

  return shownMessages(query, messages, listed, titles).map(({ thread, found, match }): Entry => ({
    key: `message:${thread.id}`,
    title: thread.title,
    text: foldedText(thread.title),
    message: AppMessage.PickedMessage({
      thread: thread.id,
      sequence: match.sequence,
      query: found,
    }),
    thread,
    excerpt: { ...match, query: found },
  }))
}

const paletteGroups = (
  scope: PaletteScope,
  palette: CommandPalette,
): ReadonlyArray<PaletteGroup<Message>> => {
  const { live, setAside } = listedThreads(scope)
  const commands = { name: 'Commands', entries: commandEntries(scope) } as const

  if (queryWords(palette.query).length === 0) {
    const open = shownThread(scope)?.id

    const recent = inOpeningOrder(live, palette)
      .filter(({ id }) => id !== open)
      .slice(0, recentCount)

    return [{ name: 'Threads', entries: recent.map(threadEntry) } as const, commands].filter(
      ({ entries }) => entries.length > 0,
    )
  }

  const threads = inOpeningOrder([...live, ...setAside], palette)

  const ranked = rankedGroups<Entry, PaletteGroup<Message>>(
    [
      { name: 'Threads', entries: threads.map(threadEntry) },
      { name: 'Projects', entries: projectEntries(scope) },
      commands,
      { name: 'Settings', entries: settingsEntries(scope.model) },
    ],
    palette.query,
  )

  const titled = ranked.find(({ name }) => name === 'Threads')?.entries ?? []
  const messages = messageEntries(scope, palette.query, threads, titled)

  return messages.length > 0 ? [...ranked, { name: 'Messages', entries: messages }] : ranked
}

const closedPalette = AppDef.update('ClosedPalette', ($) => $.evolve({ palette: null }))

const editedQuery = ($: AppUpdate, query: string) =>
  $.evolve({
    palette: (palette) =>
      palette && { ...palette, query, active: null, reveal: palette.reveal + 1 },
  })

const openPalette = ($: AppUpdate) => {
  const { model, queries } = $

  if (!AsyncResult.isSuccess(queries.workspace)) {
    return model
  }

  const { live, setAside } = listedThreads($)
  const thread = queries.workspace.value.preview ? undefined : shownThread($)
  const opening = model.threadMenuOpenings + 1

  return $.evolve({
    palette: {
      query: '',
      active: null,
      reveal: 0,
      activity: Object.fromEntries(
        [...live, ...setAside].map(({ id, lastActivityAt }) => [id, lastActivityAt ?? 0]),
      ),
      opening,
      location: null,
    },
    threadMenuOpenings: opening,
    threadMenu: null,
    threadOptions: false,
    groupMenu: null,
    modelMenu: null,
    viewMenu: false,
    projectMenu: false,
    projectOptions: null,
  }).run(...(thread === undefined ? [] : [loadThreadLocation(thread.id, opening)]))
}

const shownEntries = ($: AppUpdate) =>
  $.model.palette === null ? [] : paletteEntries(paletteGroups($, $.model.palette))

const shownSidebar = ({ overlaidSidebar, overlaidPanel, workerPanel }: AppModel) => ({
  workerPanel: overlaidPanel && workerPanel.open ? closedPanel(workerPanel) : workerPanel,
  panelOpen: overlaidSidebar,
  rail: shownRail,
  settings: null,
})

const shownRow = ($: AppUpdate) => {
  const { model, queries } = $
  const row = shownThread($)

  if (row === undefined || !AsyncResult.isSuccess(queries.workspace)) {
    return {}
  }

  const live = liveSidebar(queries.workspace.value, queries.thread, row.id, model.threadChanges)

  if (shownSidebarOrder(live, model, row.id).some(({ id }) => id === row.id)) {
    return {}
  }

  const folded = new Set([row.project, ...(row.group ? [groupKey(row.project, row.group.id)] : [])])

  return {
    view: isArchived(row, model.archives[row.id]) ? ('Archived' as const) : model.listView,
    collapsed: model.collapsed.filter((key) => !folded.has(key)),
  }
}

const runEntry = ($: AppUpdate, entry: Entry | undefined) => {
  if (entry === undefined) {
    return $.model
  }

  const { collapsed = $.model.collapsed, ...row } = entry.reveals === 'Thread' ? shownRow($) : {}

  return $.evolve({
    palette: null,
    ...(entry.reveals !== undefined && shownSidebar($.model)),
    ...row,
    collapsed,
  }).run(
    ...(collapsed.length === $.model.collapsed.length ? [] : [savedFoldedGroups(collapsed)]),
    HtmlCommand.waitForPaint(() => entry.message),
  )
}

export const paletteUpdates = {
  ToggledPalette: AppDef.update('ToggledPalette', ($) =>
    $.model.palette === null ? openPalette($) : $.evolve({ palette: null }),
  ),
  EditedPaletteQuery: AppDef.update('EditedPaletteQuery', ($, { query }) => editedQuery($, query)),
  SteppedPaletteEntry: AppDef.update('SteppedPaletteEntry', ($, { step }) => {
    const entries = shownEntries($)
    const current = highlightedEntry(entries, $.model.palette?.active ?? null)
    const at = current === undefined ? -1 : entries.indexOf(current)
    const active = entries[ListNavigation.step(at, entries.length - 1, step)]?.key ?? null

    return $.evolve({
      palette: (palette) => palette && { ...palette, active, reveal: palette.reveal + 1 },
    })
  }),
  PointedPaletteEntry: AppDef.update('PointedPaletteEntry', ($, { key }) =>
    $.evolve({ palette: (palette) => palette && { ...palette, active: key } }),
  ),
  EnteredPalette: AppDef.update('EnteredPalette', ($, { shown }) =>
    $.model.palette === null
      ? $.model
      : runEntry($, enteredEntry(shownEntries($), $.model.palette, shown)),
  ),
  PickedPaletteEntry: AppDef.update('PickedPaletteEntry', ($, { key }) =>
    runEntry(
      $,
      shownEntries($).find((entry) => entry.key === key),
    ),
  ),
  EscapedPalette: AppDef.update('EscapedPalette', ($) =>
    $.model.palette === null || $.model.palette.query === ''
      ? $.evolve({ palette: null })
      : editedQuery($, ''),
  ),
  ClosedPalette: closedPalette,
}

const paletteActions = {
  edited: (query: string) => AppMessage.EditedPaletteQuery({ query }),
  stepped: (step: 1 | -1) => AppMessage.SteppedPaletteEntry({ step }),
  pointed: (key: string) => AppMessage.PointedPaletteEntry({ key }),
  entered: (shown: { readonly query: string; readonly key: string | null }) =>
    AppMessage.EnteredPalette({ shown }),
  picked: (key: string) => AppMessage.PickedPaletteEntry({ key }),
  escaped: AppMessage.EscapedPalette(),
  closed: AppMessage.ClosedPalette(),
}

export const appPalette = (h: H, scope: PaletteScope) => {
  const { palette, sidebarNow, pullRequestBadges } = scope.model

  return (
    palette !== null &&
    commandPalette(
      h,
      {
        query: palette.query,
        active: palette.active,
        reveal: palette.reveal,
        groups: paletteGroups(scope, palette),
        now: sidebarNow,
        badges: pullRequestBadges,
        messages: messageSearchStatus(palette.query, scope.queries.messages),
      },
      paletteActions,
    )
  )
}
