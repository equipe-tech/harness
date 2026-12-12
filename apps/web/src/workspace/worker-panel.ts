import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { clampWidth, ownsDrag, WidthDrag } from './width-drag.ts'

export const panelWidthLimits = { min: 320, max: 640, step: 16 }

export const overlaidPanelQuery = '(max-width: 1020px)'

export const WorkerPanel = Schema.Struct({
  tray: Schema.Boolean,
  open: Schema.Boolean,
  worker: Schema.NullOr(ThreadId),
  overview: Schema.Boolean,
  maximized: Schema.Boolean,
  width: Schema.Number,
  resize: Schema.NullOr(WidthDrag),
})

export type WorkerPanel = typeof WorkerPanel.Type

export const closedWorkerPanel: WorkerPanel = {
  tray: false,
  open: false,
  worker: null,
  overview: false,
  maximized: false,
  width: 420,
  resize: null,
}

export const closedPanel = (panel: WorkerPanel): WorkerPanel => ({
  ...closedWorkerPanel,
  width: panel.width,
})

export const openedWorker = (panel: WorkerPanel, worker: ThreadId): WorkerPanel => ({
  ...panel,
  open: true,
  worker,
  overview: false,
})

export const openedOverview = (panel: WorkerPanel): WorkerPanel => ({
  ...panel,
  tray: false,
  open: true,
  overview: true,
})

export const coversCoordinator = ({ open, maximized }: WorkerPanel, overlaid: boolean) =>
  open && (maximized || overlaid)

export const shownWorker = ({ open, overview, worker }: WorkerPanel) =>
  open && !overview ? worker : null

export const nudgedWidth = (panel: WorkerPanel, steps: number): WorkerPanel => ({
  ...panel,
  width: clampWidth(panelWidthLimits, panel.width + steps * panelWidthLimits.step),
})

export const startedResize = (panel: WorkerPanel, x: number, pointer: number): WorkerPanel => ({
  ...panel,
  resize: { x, width: panel.width, pointer },
})

export const movedResize = (panel: WorkerPanel, x: number, pointer: number): WorkerPanel =>
  panel.resize === null || !ownsDrag(panel.resize, pointer)
    ? panel
    : { ...panel, width: clampWidth(panelWidthLimits, panel.resize.width + panel.resize.x - x) }

export const endedResize = (panel: WorkerPanel): WorkerPanel =>
  panel.resize === null ? panel : { ...panel, resize: null }

export const cancelledResize = (panel: WorkerPanel): WorkerPanel =>
  panel.resize === null ? panel : { ...panel, width: panel.resize.width, resize: null }

export const workersOf = (workspace: Workspace, coordinator: ThreadDetail) => {
  const workers = workspace.threads.filter((thread) => thread.coordinator === coordinator.id)
  const order = coordinator.workers

  if (workers.length < 2 || order === undefined) {
    return workers
  }

  const ranks = new Map(order.map((id, rank) => [id, rank]))

  return workers.sort(
    (left, right) => (ranks.get(left.id) ?? order.length) - (ranks.get(right.id) ?? order.length),
  )
}

export const isActiveWorker = ({ status }: ThreadSummary) =>
  status === 'Running' || status === 'Waiting'
