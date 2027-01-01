import type { ThreadId } from '@harness/contracts/ids'
import type { WorkerProfile } from '@harness/contracts/worker-profile'
import type { ThreadDetail, ThreadSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import type { WorkDisplay } from '../../settings/preferences.ts'
import { commandGlyph, sameCommand, targetOf } from '../background-commands.ts'
import type { CommandList, CommandTarget } from '../background-commands.ts'
import { foldFinished } from '../finished-fold.ts'
import type { FinishedList } from '../finished-fold.ts'
import { lastActive } from '../thread-row-detail.ts'
import { workingElapsed } from '../work-summary.ts'
import { isActiveWorker, showsPullRequest, showsTerminals, shownWorker } from '../worker-panel.ts'
import type { DockedPreview, WorkerPanel } from '../worker-panel.ts'
import { workspaceNotice } from '../workspace-notice.ts'
import { activityRow, finishedToggle, overviewHeading, trayHeading } from './ActivityRow.ts'
import { commandDetail, commandOverview } from './BackgroundCommands.ts'
import { conversation } from './Conversation.ts'
import { panelFrame } from './PanelFrame.ts'
import { activityTab, closeTab, participantsTab, roomTab, sideChatsTab } from './PanelTabs.ts'
import type { SideChatsView } from './PanelTabs.ts'
import { previewPanel } from './PreviewPanel.ts'
import type { ShownPreview } from './PreviewPanel.ts'
import { backToChat, panelTab, pullRequestTabList } from './PullRequestTabs.ts'
import type { PullRequestTabs } from './PullRequestTabs.ts'
import type { TerminalTab } from './Terminals.ts'
import { activeGroups } from './WorkerBadges.ts'
import { identityText, workerIdentity } from './WorkerIdentity.ts'

type Result<A> = AsyncResult.AsyncResult<A, WorkspaceError>

export type WorkerActions<M> = {
  readonly toggledTray: M
  readonly openedWorker: (id: ThreadId) => M
  readonly openedOverview: M
  readonly toggledFinished: (list: FinishedList) => M
  readonly focusedRow: (row: string | null) => M
  readonly openedCommand: (target: CommandTarget) => M
  readonly pickedPreview: (preview: DockedPreview) => M
  readonly closedPreview: M
  readonly toggledCommands: M
  readonly closedCommand: M
  readonly deletedCommand: (id: ThreadId, target: CommandTarget) => M
  readonly retriedCommands: M
  readonly closedTab: M
  readonly closedPanel: M
  readonly toggledMaximized: M
  readonly startedResize: (x: number, pointer: number) => M
  readonly movedResize: (x: number, pointer: number) => M
  readonly cancelledResize: M
  readonly nudgedWidth: (steps: number) => M
}

const workerTrayTime = (worker: ThreadSummary, now: number | null) => {
  const elapsed = isActiveWorker(worker)
    ? workingElapsed(worker.runStartedAt ?? null, now)
    : undefined

  if (elapsed !== undefined) {
    return elapsed
  }

  const age = lastActive(worker, now)

  return age === undefined ? undefined : `Last active ${age} ago`
}

const workerFinishedAt = ({ status, lastActivityAt }: ThreadSummary) =>
  status === 'Done' || status === 'Idle' ? (lastActivityAt ?? 0) : undefined

const workerRow = <M>(
  h: Html.H<M>,
  worker: ThreadSummary,
  time: string | undefined,
  current: boolean,
  open: M,
  profile?: WorkerProfile,
) =>
  h.li.key(worker.id).children(
    activityRow(h, {
      title: worker.title,
      status: worker.status,
      time,
      current,
      open,
      drag: worker.coordinator && {
        _tag: 'Worker',
        id: worker.id,
        coordinator: worker.coordinator,
        title: worker.title,
        provider: worker.provider,
      },
      hint: profile && `${worker.title}\n${identityText(profile)}`,
      identity:
        profile &&
        workerFinishedAt(worker) === undefined &&
        workerIdentity(h, worker.provider, profile),
    }),
  )

export const workerTray = <M>(
  h: Html.H<M>,
  workers: ReadonlyArray<ThreadSummary>,
  panel: WorkerPanel,
  now: number | null,
  actions: WorkerActions<M>,
) => {
  const current = shownWorker(panel)

  return h.div
    .class('worker-tray')
    .attr('aria-label', 'Active workers')
    .attr('role', 'group')
    .children(
      activeGroups(workers).map(({ status, members }, index) =>
        h.section
          .key(status)
          .children(
            trayHeading(
              h,
              status,
              index === 0
                ? { label: 'Hide active workers', action: actions.toggledTray }
                : undefined,
            ),
            h.ul(
              members.map((worker) =>
                workerRow(
                  h,
                  worker,
                  workerTrayTime(worker, now),
                  worker.id === current,
                  actions.openedWorker(worker.id),
                ),
              ),
            ),
          ),
      ),
    )
}

const workerOverview = <M, R>(
  h: Html.H<M>,
  { workers, profiles, panel, now }: PanelView<M, R>,
  actions: WorkerActions<M>,
) => {
  const expanded = panel.unfolded.includes('Workers')

  const { shown, folded } = foldFinished(
    workers,
    workerFinishedAt,
    expanded,
    ({ id }) => id === panel.focusedRow,
  )

  return h.section
    .attr('aria-label', 'All workers')
    .children(
      overviewHeading(h, 'Workers', workers.length),
      h.ul(
        shown.map((worker) =>
          workerRow(
            h,
            worker,
            lastActive(worker, now),
            false,
            actions.openedWorker(worker.id),
            profiles.get(worker.id),
          ).on('focusin', actions.focusedRow(worker.id)),
        ),
      ),
      finishedToggle(h, folded, expanded, actions.toggledFinished('Workers')),
    )
}

const overview = <M, R>(h: Html.H<M>, view: PanelView<M, R>, actions: WorkerActions<M>) => {
  const { workers, list, panel, now, markRead, environment } = view

  return h.div
    .class('worker-overview')
    .on('focusin', actions.focusedRow(null))
    .children(
      environment,
      workers.length > 0 && workerOverview(h, view, actions),
      list && commandOverview(h, { list, panel, now, live: markRead }, actions),
    )
}

export type PanelView<M, R> = {
  readonly id: ThreadId
  readonly list: CommandList | null
  readonly workers: ReadonlyArray<ThreadSummary>
  readonly profiles: ReadonlyMap<ThreadId, WorkerProfile>
  readonly panel: WorkerPanel
  readonly now: number | null
  readonly workspace: Result<unknown>
  readonly detail: Result<ThreadDetail>
  readonly markRead: boolean
  readonly workDisplay: WorkDisplay
  readonly environment?: View.Input<M, R>
  readonly pullRequest?: PullRequestTabs<M, R> | undefined
  readonly preview?: ShownPreview | undefined
  readonly terminal?: TerminalTab<M, R> | undefined
  readonly room?: M | undefined
  readonly sideChats?: SideChatsView<M, R> | undefined
  readonly participants?: SideChatsView<M, R> | undefined
}

const workerView = <M, R>(h: Html.H<M>, view: PanelView<M, R>, id: ThreadId) => {
  const { detail } = view

  return AsyncResult.isSuccess(detail) && detail.value.id === id
    ? conversation(h, detail.value, view.markRead, [], view.workDisplay, {
        label: 'Worker conversation',
      })
    : workspaceNotice(h, view.workspace, detail, id)
}

const workerHeader = <M, R>(
  h: Html.H<M>,
  { profiles, now }: PanelView<M, R>,
  worker: ThreadSummary | undefined,
) => {
  if (!worker) {
    return undefined
  }

  const profile = profiles.get(worker.id)
  const time = workerTrayTime(worker, now)

  return h.div
    .class('worker-header')
    .attrs({ role: 'group', 'aria-label': 'Worker details' })
    .children(
      h.h2.class('truncate').attr('title', worker.title).children(worker.title),
      time !== undefined && h.span.class('worker-age').children(time),
      profile && workerIdentity(h, worker.provider, profile),
    )
}

type Tabs<M, R> = Pick<
  PanelView<M, R>,
  | 'panel'
  | 'list'
  | 'workers'
  | 'pullRequest'
  | 'terminal'
  | 'preview'
  | 'sideChats'
  | 'participants'
  | 'room'
>

const openedTab = <M, R>({
  panel,
  pullRequest,
  terminal,
  preview,
  sideChats,
  participants,
}: Tabs<M, R>) => ({
  participants: panel.view === 'Participants' ? participants : undefined,
  sideChats: panel.view === 'SideChat' ? sideChats : undefined,
  pullRequest: showsPullRequest(panel) ? pullRequest : undefined,
  terminal: showsTerminals(panel) ? terminal : undefined,
  preview: panel.view === 'Preview' ? preview : undefined,
})

const panelSelection = <M, R>(view: Tabs<M, R>) => {
  const { panel, list, workers } = view
  const command = list?.commands.find((item) => sameCommand(item, panel.command))
  const selected = panel.view === 'Command' ? command : undefined
  const worker = workers.find(({ id }) => id === panel.worker)
  const shown = shownWorker(panel) === worker?.id ? worker : undefined
  const tab = openedTab(view)

  const overview =
    panel.view !== 'Room' &&
    ![selected, shown, ...Object.values(tab)].some((open) => open !== undefined)

  return { command, selected, worker, shown, ...tab, overview }
}

const panelBody = <M, R>(
  h: Html.H<M>,
  view: PanelView<M, R>,
  {
    selected,
    shown,
    pullRequest,
    terminal,
    preview,
    sideChats,
    participants,
  }: ReturnType<typeof panelSelection<M, R>>,
  actions: WorkerActions<M>,
) => {
  if (preview) {
    return previewPanel(h, view.id, preview, actions.pickedPreview)
  }

  if (selected) {
    return commandDetail(h, view.id, selected, view.now)
  }

  if (shown) {
    return workerView(h, view, shown.id)
  }

  return (
    (pullRequest ?? terminal ?? sideChats ?? participants)?.body() ?? overview(h, view, actions)
  )
}

const previewTab = <M>(
  h: Html.H<M>,
  { preview }: ShownPreview,
  active: boolean,
  actions: WorkerActions<M>,
) =>
  h.div
    .key('preview')
    .class('worker-tab')
    .children(
      panelTab(h, active, actions.pickedPreview(preview)).children('Preview'),
      closeTab(h, 'Close preview tab', actions.closedPreview),
    )

const panelTabs = <M, R>(
  h: Html.H<M>,
  {
    panel,
    pullRequest: tabs,
    terminal: terminals,
    preview: docked,
    sideChats: chats,
    participants: people,
    room,
  }: Tabs<M, R>,
  {
    command,
    selected,
    worker,
    shown,
    terminal,
    preview,
    overview,
    sideChats,
    participants,
  }: ReturnType<typeof panelSelection<M, R>>,
  actions: WorkerActions<M>,
) =>
  h.nav
    .class('worker-tab-list')
    .attr('aria-label', 'Environment views')
    .children(
      h.div
        .class('worker-tab')
        .children(
          panelTab(h, overview, actions.openedOverview)
            .attr('data-worker-overview', '')
            .children('Overview'),
        ),
      tabs && pullRequestTabList(h, panel, tabs),
      terminals &&
        h.div
          .key('terminal')
          .class('worker-tab pull-request-tab')
          .children(panelTab(h, terminal !== undefined, terminals.opened).children('Terminal')),
      chats && sideChatsTab(h, chats, sideChats !== undefined),
      people && participantsTab(h, people, participants !== undefined),
      room !== undefined && roomTab(h, room, panel.view === 'Room'),
      docked && previewTab(h, docked, preview !== undefined, actions),
      worker &&
        activityTab(
          h,
          worker.title,
          worker.status,
          shown !== undefined,
          actions.openedWorker(worker.id),
          actions.closedTab,
          'Close worker tab',
        ),
      command &&
        activityTab(
          h,
          command.name,
          commandGlyph(command),
          selected !== undefined,
          actions.openedCommand(targetOf(command)),
          actions.closedCommand,
          'Close command tab',
        ),
    )

export const memberTabs = <M, R>(h: Html.H<M>, view: Tabs<M, R>, actions: WorkerActions<M>) =>
  panelTabs(h, view, panelSelection(view), actions)

export const workerPanel = <M, R>(
  h: Html.H<M>,
  view: PanelView<M, R>,
  actions: WorkerActions<M>,
) => {
  const { panel } = view
  const selection = panelSelection(view)
  const { selected, shown, pullRequest } = selection

  return panelFrame(
    h,
    view,
    actions,
    selected ? 'Background commands' : 'Environment',
    [
      pullRequest && panel.maximized && backToChat(h, actions.toggledMaximized),
      panelTabs(h, view, selection, actions),
    ],
    panelBody(h, view, selection, actions),
    { header: workerHeader(h, view, shown) },
  )
}
