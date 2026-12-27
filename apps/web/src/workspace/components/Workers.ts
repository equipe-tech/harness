import type { ThreadId } from '@harness/contracts/ids'
import type { WorkerProfile } from '@harness/contracts/worker-profile'
import type { ThreadDetail, ThreadSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { resizer } from '#components/Resizer'
import type { ResizerActions } from '#components/Resizer'
import { ReturnFocus } from '#components/ReturnFocus'
import { styleLength } from '#components/StyleLength'
import { threadStatus } from '#components/ThreadStatus'

import type { WorkDisplay } from '../../settings/preferences.ts'
import { commandGlyph, sameCommand, targetOf } from '../background-commands.ts'
import type { CommandList, CommandTarget } from '../background-commands.ts'
import { counted } from '../count-label.ts'
import { foldFinished } from '../finished-fold.ts'
import type { FinishedList } from '../finished-fold.ts'
import { activityAge } from '../thread-summary.ts'
import { workingElapsed } from '../work-summary.ts'
import {
  isActiveWorker,
  panelWidthLimits,
  showsPullRequest,
  showsTerminals,
  shownWorker,
} from '../worker-panel.ts'
import type { WorkerPanel } from '../worker-panel.ts'
import { workspaceNotice } from '../workspace-notice.ts'
import { activityRow, finishedToggle, overviewHeading, trayHeading } from './ActivityRow.ts'
import { commandDetail, commandOverview } from './BackgroundCommands.ts'
import { conversation } from './Conversation.ts'
import { backToChat, panelTab, pullRequestBar, pullRequestTabList } from './PullRequestTabs.ts'
import type { PullRequestTabs } from './PullRequestTabs.ts'
import type { TerminalTab } from './Terminals.ts'
import { identityText, workerIdentity } from './WorkerIdentity.ts'

type Status = ThreadSummary['status']

type Result<A> = AsyncResult.AsyncResult<A, WorkspaceError>

export type WorkerActions<M> = {
  readonly toggledTray: M
  readonly openedWorker: (id: ThreadId) => M
  readonly openedOverview: M
  readonly toggledFinished: (list: FinishedList) => M
  readonly focusedRow: (row: string | null) => M
  readonly openedCommand: (target: CommandTarget) => M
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

const activeStatuses = ['Running', 'Waiting'] as const

const activeGroups = (workers: ReadonlyArray<ThreadSummary>) =>
  activeStatuses.flatMap((status) => {
    const members = workers.filter((worker) => worker.status === status)

    return members.length === 0 ? [] : [{ status, members }]
  })

export const workerBadge = <M>(
  h: Html.H<M>,
  workers: ReadonlyArray<ThreadSummary>,
  actions: WorkerActions<M>,
) => {
  const shown = activeGroups(workers).map(({ status, members }) => ({
    status,
    label: `${members.length} ${status.toLowerCase()}`,
  }))

  return h.button
    .class('worker-badge')
    .attrs({
      type: 'button',
      'aria-label': `Workers: ${shown.map(({ label }) => label).join(', ')}`,
      'aria-expanded': 'false',
    })
    .on('click', actions.toggledTray)
    .children(
      shown.map(({ status, label }) =>
        h.span.key(status).class('worker-count').children(threadStatus(h, status), label),
      ),
      icon(h, 'chevronUp'),
    )
}

export const commandBadge = <M>(h: Html.H<M>, count: number, actions: WorkerActions<M>) =>
  h.button
    .class('worker-badge command-badge')
    .attrs({
      type: 'button',
      'aria-label': 'Background commands',
      'aria-description': `${count} active`,
      'aria-expanded': 'false',
    })
    .on('click', actions.toggledCommands)
    .children(
      h.span.class('worker-count').children(icon(h, 'terminal'), counted(count, 'command')),
      icon(h, 'chevronUp'),
    )

export const workersOpener = <M>(h: Html.H<M>, actions: WorkerActions<M>) =>
  h.button
    .class(`toggle-workers ${buttonClass({ variant: 'ghost', iconOnly: true })}`)
    .attrs({
      type: 'button',
      'aria-label': 'Open the environment panel',
      title: 'Environment',
    })
    .on('click', actions.openedOverview)
    .children(icon(h, 'panelRight'))

const workerAge = (worker: ThreadSummary, now: number | null) =>
  worker.lastActivityAt === null || now === null
    ? undefined
    : activityAge(worker.lastActivityAt, now)

const workerTrayTime = (worker: ThreadSummary, now: number | null) => {
  const elapsed = isActiveWorker(worker)
    ? workingElapsed(worker.runStartedAt ?? null, now)
    : undefined

  if (elapsed !== undefined) {
    return elapsed
  }

  const age = workerAge(worker, now)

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

export const PanelWidth = styleLength('PanelWidth', '--worker-panel')

const resizerActions = <M>(actions: WorkerActions<M>): ResizerActions<M> => ({
  started: actions.startedResize,
  moved: actions.movedResize,
  cancelled: actions.cancelledResize,
  nudged: actions.nudgedWidth,
})

const panelResizer = <M>(h: Html.H<M>, panel: WorkerPanel, actions: WorkerActions<M>) =>
  resizer(
    h,
    {
      label:
        panel.view === 'Command' ? 'Resize the commands panel' : 'Resize the environment panel',
      placement: 'panel-resizer',
      width: panel.width,
      ...panelWidthLimits,
      resizing: panel.resize !== null,
      grows: 'ArrowLeft',
    },
    resizerActions(actions),
  )

const activityTab = <M>(
  h: Html.H<M>,
  title: string,
  status: Status,
  active: boolean,
  open: M,
  close: M,
  label: string,
) =>
  h.div
    .key(label)
    .class('worker-tab')
    .children(
      panelTab(h, active, open)
        .attr('title', title)
        .children(threadStatus(h, status), h.span.class('truncate').children(title)),
      h.button
        .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
        .attrs({ type: 'button', 'aria-label': label, title: label })
        .onMount(ReturnFocus({ container: '.worker-tab-list', target: '[data-worker-overview]' }))
        .on('click', close)
        .children(icon(h, 'close')),
    )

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
            workerAge(worker, now),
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

type PanelView<M, R> = {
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
  readonly terminal?: TerminalTab<M, R> | undefined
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

const panelActions = <M, R>(
  h: Html.H<M>,
  { panel, pullRequest }: PanelView<M, R>,
  actions: WorkerActions<M>,
) => {
  const commands = panel.view === 'Command'
  const leads = pullRequest !== undefined && showsPullRequest(panel) && panel.maximized

  return h.div.class('worker-actions').children(
    pullRequest && pullRequestBar(h, panel, pullRequest),
    !leads &&
      h.button
        .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
        .attrs({
          type: 'button',
          'aria-label': commands ? 'Maximize the commands panel' : 'Maximize the environment panel',
          'aria-pressed': `${panel.maximized}`,
        })
        .on('click', actions.toggledMaximized)
        .children(icon(h, panel.maximized ? 'collapse' : 'expand')),
    h.button
      .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
      .attrs({
        type: 'button',
        'aria-label': commands ? 'Close the commands panel' : 'Close the environment panel',
      })
      .on('click', actions.closedPanel)
      .children(icon(h, 'close')),
  )
}

const panelSelection = <M, R>(view: PanelView<M, R>) => {
  const { panel, list, workers, pullRequest: tabs } = view
  const command = list?.commands.find((item) => sameCommand(item, panel.command))
  const selected = panel.view === 'Command' ? command : undefined
  const worker = workers.find(({ id }) => id === panel.worker)
  const shown = shownWorker(panel) === worker?.id ? worker : undefined

  const pullRequest = showsPullRequest(panel) ? tabs : undefined
  const terminal = showsTerminals(panel) ? view.terminal : undefined

  const overview = !selected && !shown && !pullRequest && !terminal

  return { command, selected, worker, shown, pullRequest, terminal, overview }
}

const panelBody = <M, R>(
  h: Html.H<M>,
  view: PanelView<M, R>,
  { selected, shown, pullRequest, terminal }: ReturnType<typeof panelSelection<M, R>>,
  actions: WorkerActions<M>,
) => {
  if (selected) {
    return commandDetail(h, view.id, selected, view.now)
  }

  if (shown) {
    return workerView(h, view, shown.id)
  }

  return (pullRequest ?? terminal)?.body() ?? overview(h, view, actions)
}

export const workerPanel = <M, R>(
  h: Html.H<M>,
  view: PanelView<M, R>,
  actions: WorkerActions<M>,
) => {
  const { panel } = view
  const selection = panelSelection(view)
  const { command, selected, worker, shown, pullRequest, terminal } = selection

  return h.div
    .class('worker-dock')
    .onMount(PanelWidth({ width: panel.width }))
    .children(
      !panel.maximized && panelResizer(h, panel, actions),
      h.aside
        .class('worker-panel')
        .attr('aria-label', selected ? 'Background commands' : 'Environment')
        .children(
          h.header.class('worker-tabs').children(
            pullRequest && panel.maximized && backToChat(h, actions.toggledMaximized),
            h.nav
              .class('worker-tab-list')
              .attr('aria-label', 'Environment views')
              .children(
                h.div
                  .class('worker-tab')
                  .children(
                    panelTab(h, selection.overview, actions.openedOverview)
                      .attr('data-worker-overview', '')
                      .children('Overview'),
                  ),
                view.pullRequest && pullRequestTabList(h, panel, view.pullRequest),
                view.terminal &&
                  h.div
                    .key('terminal')
                    .class('worker-tab pull-request-tab')
                    .children(
                      panelTab(h, terminal !== undefined, view.terminal.opened).children(
                        'Terminal',
                      ),
                    ),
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
              ),
            panelActions(h, view, actions),
          ),
          workerHeader(h, view, shown),
          panelBody(h, view, selection, actions),
        ),
    )
}
