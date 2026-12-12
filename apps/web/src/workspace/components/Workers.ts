import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { resizer } from '#components/Resizer'
import type { ResizerActions } from '#components/Resizer'
import { ReturnFocus } from '#components/ReturnFocus'
import { styleLength } from '#components/StyleLength'
import { threadStatus } from '#components/ThreadStatus'

import type { WorkDisplay } from '../../settings/preferences.ts'
import { activityAge } from '../thread-summary.ts'
import { workingElapsed } from '../work-summary.ts'
import { panelWidthLimits, shownWorker } from '../worker-panel.ts'
import type { WorkerPanel } from '../worker-panel.ts'
import { workspaceNotice } from '../workspace-notice.ts'
import { conversation } from './Conversation.ts'

type Status = ThreadSummary['status']

type Result<A> = AsyncResult.AsyncResult<A, WorkspaceError>

export type WorkerActions<M> = {
  readonly toggledTray: M
  readonly openedWorker: (id: ThreadId) => M
  readonly openedOverview: M
  readonly closedTab: M
  readonly closedPanel: M
  readonly toggledMaximized: M
  readonly startedResize: (x: number, pointer: number) => M
  readonly movedResize: (x: number, pointer: number) => M
  readonly cancelledResize: M
  readonly nudgedWidth: (steps: number) => M
}

const countWords: Record<Status, string> = {
  Running: 'running',
  Waiting: 'waiting',
  Failed: 'failed',
  Done: 'done',
  Idle: 'idle',
}

const activeStatuses: ReadonlyArray<Status> = ['Running', 'Waiting']

const counts = (workers: ReadonlyArray<ThreadSummary>, statuses: ReadonlyArray<Status>) =>
  statuses.flatMap((status) => {
    const count = workers.filter((worker) => worker.status === status).length

    return count === 0 ? [] : [{ status, count }]
  })

export const workerBadge = <M>(
  h: Html.H<M>,
  workers: ReadonlyArray<ThreadSummary>,
  actions: WorkerActions<M>,
) => {
  const shown = counts(workers, activeStatuses)

  return h.button
    .class('worker-badge')
    .attrs({
      type: 'button',
      'aria-label': `Workers: ${shown.map(({ status, count }) => `${count} ${countWords[status]}`).join(', ')}`,
      'aria-expanded': 'false',
    })
    .on('click', actions.toggledTray)
    .children(
      shown.map(({ status, count }) =>
        h.span
          .key(status)
          .class('worker-count')
          .children(threadStatus(h, status), `${count} ${countWords[status]}`),
      ),
      icon(h, 'chevronUp'),
    )
}

export const workersOpener = <M>(h: Html.H<M>, actions: WorkerActions<M>) =>
  h.button
    .class(`toggle-workers ${buttonClass({ variant: 'ghost', iconOnly: true })}`)
    .attrs({ type: 'button', 'aria-label': 'Open the workers panel' })
    .on('click', actions.openedOverview)
    .children(icon(h, 'panelRight'))

const workerAge = (worker: ThreadSummary, now: number | null) =>
  worker.lastActivityAt === null || now === null
    ? undefined
    : activityAge(worker.lastActivityAt, now)

const workerTrayTime = (worker: ThreadSummary, now: number | null) => {
  const elapsed = workingElapsed(worker.runStartedAt ?? null, now)

  if (elapsed !== undefined) {
    return elapsed
  }

  const age = workerAge(worker, now)

  return age === undefined ? undefined : `Last active ${age} ago`
}

const workerRow = <M>(
  h: Html.H<M>,
  worker: ThreadSummary,
  time: string | undefined,
  current: boolean,
  open: M,
) =>
  h.li.key(worker.id).children(
    h.button
      .class('worker-row')
      .attrs({
        type: 'button',
        title: worker.title,
        'data-status': worker.status,
        'aria-current': current ? 'true' : undefined,
      })
      .on('click', open)
      .children(
        threadStatus(h, worker.status),
        h.span.class('thread-title').children(worker.title),
        time !== undefined && h.span.class('worker-age').children(time),
      ),
  )

const trayGroupLabels: Partial<Record<Status, string>> = { Running: 'Running', Waiting: 'Waiting' }

export const workerTray = <M>(
  h: Html.H<M>,
  workers: ReadonlyArray<ThreadSummary>,
  panel: WorkerPanel,
  now: number | null,
  actions: WorkerActions<M>,
) => {
  const groups = activeStatuses.flatMap((status) => {
    const members = workers.filter((worker) => worker.status === status)

    return members.length === 0 ? [] : [{ status, members }]
  })

  const current = shownWorker(panel)

  return h.div
    .class('worker-tray')
    .attr('aria-label', 'Active workers')
    .attr('role', 'group')
    .children(
      groups.map(({ status, members }, index) =>
        h.section.key(status).children(
          h.div.class('worker-group').children(
            h.h2.children(trayGroupLabels[status]),
            index === 0 &&
              h.button
                .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
                .attrs({ type: 'button', 'aria-label': 'Hide active workers' })
                .on('click', actions.toggledTray)
                .children(icon(h, 'chevronDown')),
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
      label: 'Resize the workers panel',
      placement: 'panel-resizer',
      width: panel.width,
      ...panelWidthLimits,
      resizing: panel.resize !== null,
      grows: 'ArrowLeft',
    },
    resizerActions(actions),
  )

const tab = <M>(h: Html.H<M>, pressed: boolean, open: M) =>
  h.button
    .class('worker-tab-select')
    .attrs({ type: 'button', 'aria-pressed': `${pressed}` })
    .on('click', open)

const overview = <M>(
  h: Html.H<M>,
  workers: ReadonlyArray<ThreadSummary>,
  now: number | null,
  actions: WorkerActions<M>,
) =>
  h.section
    .class('worker-overview')
    .attr('aria-label', 'All workers')
    .children(
      h.h2
        .class('worker-overview-heading')
        .children('Workers', h.span.class('worker-age').children(String(workers.length))),
      h.ul(
        workers.map((worker) =>
          workerRow(h, worker, workerAge(worker, now), false, actions.openedWorker(worker.id)),
        ),
      ),
    )

type PanelView = {
  readonly workers: ReadonlyArray<ThreadSummary>
  readonly panel: WorkerPanel
  readonly now: number | null
  readonly workspace: Result<unknown>
  readonly detail: Result<ThreadDetail>
  readonly markRead: boolean
  readonly workDisplay: WorkDisplay
}

const workerView = <M>(h: Html.H<M>, view: PanelView, id: ThreadId) => {
  const { detail } = view

  return AsyncResult.isSuccess(detail) && detail.value.id === id
    ? conversation(h, detail.value, view.markRead, [], view.workDisplay, 'Worker conversation')
    : workspaceNotice(h, view.workspace, detail, id)
}

export const workerPanel = <M>(h: Html.H<M>, view: PanelView, actions: WorkerActions<M>) => {
  const { panel, workers } = view
  const worker = workers.find(({ id }) => id === panel.worker)
  const shown = shownWorker(panel) === worker?.id ? worker : undefined

  return h.div
    .class('worker-dock')
    .onMount(PanelWidth({ width: panel.width }))
    .children(
      !panel.maximized && panelResizer(h, panel, actions),
      h.aside
        .class('worker-panel')
        .attr('aria-label', 'Workers')
        .children(
          h.header.class('worker-tabs').children(
            h.nav
              .class('worker-tab-list')
              .attr('aria-label', 'Worker views')
              .children(
                h.div.class('worker-tab').children(
                  tab(h, shown === undefined, actions.openedOverview)
                    .attr('data-worker-overview', '')
                    .children('Overview'),
                ),
                worker &&
                  h.div.class('worker-tab').children(
                    tab(h, shown !== undefined, actions.openedWorker(worker.id))
                      .attr('title', worker.title)
                      .children(
                        threadStatus(h, worker.status),
                        h.span.class('truncate').children(worker.title),
                      ),
                    h.button
                      .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
                      .attrs({
                        type: 'button',
                        'aria-label': 'Close worker tab',
                        title: 'Close worker tab',
                      })
                      .onMount(
                        ReturnFocus({
                          container: '.worker-tab-list',
                          target: '[data-worker-overview]',
                        }),
                      )
                      .on('click', actions.closedTab)
                      .children(icon(h, 'close')),
                  ),
              ),
            h.div.class('worker-actions').children(
              h.button
                .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
                .attrs({
                  type: 'button',
                  'aria-label': 'Maximize the workers panel',
                  'aria-pressed': `${panel.maximized}`,
                })
                .on('click', actions.toggledMaximized)
                .children(icon(h, panel.maximized ? 'collapse' : 'expand')),
              h.button
                .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
                .attrs({ type: 'button', 'aria-label': 'Close the workers panel' })
                .on('click', actions.closedPanel)
                .children(icon(h, 'close')),
            ),
          ),
          shown === undefined
            ? overview(h, workers, view.now, actions)
            : workerView(h, view, shown.id),
        ),
    )
}
