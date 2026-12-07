import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { threadStatus } from '#components/ThreadStatus'

import { isActiveWorker, panelWidthLimits, shownWorker } from '../worker-panel.ts'
import type { WorkerPanel } from '../worker-panel.ts'
import { workspaceNotice } from '../workspace-notice.ts'
import { conversation } from './Conversation.ts'
import { activityAge } from './Sidebar.ts'

type Status = ThreadSummary['status']

type Result<A> = AsyncResult.AsyncResult<A, WorkspaceError>

export type WorkerActions<M> = {
  readonly toggledTray: M
  readonly openedWorker: (id: ThreadId) => M
  readonly openedOverview: M
  readonly closedPanel: M
  readonly toggledMaximized: M
  readonly startedResize: (x: number) => M
  readonly movedResize: (x: number) => M
  readonly endedResize: M
  readonly cancelledResize: M
  readonly nudgedWidth: (steps: number) => M
}

const countWords: Record<Status, string> = {
  Running: 'running',
  Waiting: 'waiting',
  Failed: 'failed',
  Done: 'done',
  Idle: 'stopped',
}

const activeStatuses: ReadonlyArray<Status> = ['Running', 'Waiting']

const finishedStatuses: ReadonlyArray<Status> = ['Failed', 'Done', 'Idle']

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
  const active = workers.some(isActiveWorker)
  const shown = counts(workers, active ? activeStatuses : finishedStatuses)

  return h.div.class('worker-strip').children(
    h.button
      .class('worker-badge')
      .attrs({
        type: 'button',
        'aria-label': `Workers: ${shown.map(({ status, count }) => `${count} ${countWords[status]}`).join(', ')}`,
        'aria-expanded': active ? 'false' : undefined,
      })
      .on('click', active ? actions.toggledTray : actions.openedOverview)
      .children(
        shown.map(({ status, count }) =>
          h.span
            .key(status)
            .class('worker-count')
            .children(threadStatus(h, status), `${count} ${countWords[status]}`),
        ),
        active && icon(h, 'chevronUp'),
      ),
  )
}

const workerAge = <M>(h: Html.H<M>, worker: ThreadSummary, now: number | null) =>
  worker.lastActivityAt !== null &&
  now !== null &&
  h.span.class('worker-age').children(activityAge(worker.lastActivityAt, now))

const workerRow = <M>(
  h: Html.H<M>,
  worker: ThreadSummary,
  now: number | null,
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
        workerAge(h, worker, now),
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
              workerRow(h, worker, now, worker.id === current, actions.openedWorker(worker.id)),
            ),
          ),
        ),
      ),
    )
}

export const PanelWidth = Mount.make(
  'PanelWidth',
  {
    args: { width: Schema.Number },
    paint: (node: HTMLElement, { width }) => {
      node.style.setProperty('--worker-panel', `${width}px`)
    },
  },
  (node: HTMLElement, _initial, changes) =>
    Stream.runForEach(changes, ({ width }) =>
      Effect.sync(() => node.style.setProperty('--worker-panel', `${width}px`)),
    ).pipe(Effect.as(Component.noop)),
)

const resizer = <M>(h: Html.H<M>, panel: WorkerPanel, actions: WorkerActions<M>) => {
  const handle = h.div
    .class('panel-resizer')
    .attrs({
      role: 'separator',
      tabindex: '0',
      'aria-label': 'Resize the workers panel',
      'aria-orientation': 'vertical',
      'aria-valuenow': String(panel.width),
      'aria-valuemin': String(panelWidthLimits.min),
      'aria-valuemax': String(panelWidthLimits.max),
      'data-resizing': panel.resize === null ? undefined : '',
    })
    .on('pointerdown', ({ button, x }) => (button === 0 ? actions.startedResize(x) : undefined), {
      capturePointer: true,
      preventDefault: true,
    })
    .on(
      'keydown',
      ({ key }) => {
        switch (key) {
          case 'ArrowLeft':
            return actions.nudgedWidth(1)
          case 'ArrowRight':
            return actions.nudgedWidth(-1)
          case 'Escape':
            return panel.resize === null ? undefined : actions.cancelledResize
          default:
            return undefined
        }
      },
      { preventDefault: true },
    )
    .children(h.span.class('panel-resizer-grip').attr('aria-hidden', 'true'))

  return panel.resize === null
    ? handle
    : handle
        .on('pointermove', ({ x }) => actions.movedResize(x))
        .on('pointerup', actions.endedResize)
        .on('pointercancel', actions.cancelledResize)
}

const tab = <M>(h: Html.H<M>, pressed: boolean, open: M) =>
  h.button
    .class('worker-tab')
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
        workers.map((worker) => workerRow(h, worker, now, false, actions.openedWorker(worker.id))),
      ),
    )

type PanelView = {
  readonly workers: ReadonlyArray<ThreadSummary>
  readonly panel: WorkerPanel
  readonly now: number | null
  readonly workspace: Result<unknown>
  readonly detail: Result<ThreadDetail>
  readonly markRead: boolean
}

const workerView = <M>(h: Html.H<M>, view: PanelView, id: ThreadId) => {
  const { detail } = view

  return AsyncResult.isSuccess(detail) && detail.value.id === id
    ? conversation(h, detail.value, view.markRead, 'Worker conversation')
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
      !panel.maximized && resizer(h, panel, actions),
      h.aside
        .class('worker-panel')
        .attr('aria-label', 'Workers')
        .children(
          h.header.class('worker-tabs').children(
            h.nav
              .class('worker-tab-list')
              .attr('aria-label', 'Worker views')
              .children(
                tab(h, shown === undefined, actions.openedOverview).children('Overview'),
                worker &&
                  tab(h, shown !== undefined, actions.openedWorker(worker.id))
                    .attr('title', worker.title)
                    .children(
                      threadStatus(h, worker.status),
                      h.span.class('truncate').children(worker.title),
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
