import { ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { CommandTarget } from './background-commands.ts'
import { FinishedList } from './finished-fold.ts'
import { clampWidth, ownsDrag, WidthDrag } from './width-drag.ts'

export const panelWidthLimits = { min: 320, max: 640, step: 16 }

export const overlaidPanelQuery = '(max-width: 1020px)'

export const PullRequestView = Schema.Literals(['Pulls', 'PullRequest', 'Changes'])

export const DockedPreview = Schema.Struct({
  toolCallId: ToolCallId,
  question: Schema.Number,
  option: Schema.String,
})

export type DockedPreview = typeof DockedPreview.Type

const PanelView = Schema.Literals([
  'Overview',
  ...PullRequestView.literals,
  'Worker',
  'Command',
  'Terminal',
  'Preview',
])

export const WorkerPanel = Schema.Struct({
  tray: Schema.NullOr(Schema.Literals(['Workers', 'Commands'])),
  open: Schema.Boolean,
  worker: Schema.NullOr(ThreadId),
  view: PanelView,
  command: Schema.NullOr(CommandTarget),
  preview: Schema.NullOr(DockedPreview),
  coveredView: Schema.NullOr(PanelView),
  maximized: Schema.Boolean,
  width: Schema.Number,
  splitDiff: Schema.Boolean,
  unfolded: Schema.Array(FinishedList),
  focusedRow: Schema.NullOr(Schema.String),
  resize: Schema.NullOr(WidthDrag),
})

export type WorkerPanel = typeof WorkerPanel.Type

export const closedWorkerPanel: WorkerPanel = {
  tray: null,
  open: false,
  worker: null,
  view: 'Overview',
  command: null,
  preview: null,
  coveredView: null,
  maximized: false,
  width: 420,
  splitDiff: true,
  unfolded: [],
  focusedRow: null,
  resize: null,
}

export const closedPanel = (panel: WorkerPanel): WorkerPanel => ({
  ...closedWorkerPanel,
  width: panel.width,
  splitDiff: panel.splitDiff,
})

export const openedWorker = (panel: WorkerPanel, worker: ThreadId): WorkerPanel => ({
  ...panel,
  open: true,
  worker,
  view: 'Worker',
})

export const openedOverview = (panel: WorkerPanel): WorkerPanel => ({
  ...panel,
  tray: null,
  open: true,
  view: 'Overview',
  focusedRow: null,
})

export const toggledFinished = (panel: WorkerPanel, list: FinishedList): WorkerPanel => ({
  ...panel,
  unfolded: panel.unfolded.includes(list)
    ? panel.unfolded.filter((entry) => entry !== list)
    : [...panel.unfolded, list],
})

export const openedPullRequestView = (
  panel: WorkerPanel,
  view: typeof PullRequestView.Type,
): WorkerPanel => ({ ...panel, tray: null, open: true, view })

export const showsPullRequest = ({ open, view }: WorkerPanel) =>
  open && (view === 'Pulls' || view === 'PullRequest' || view === 'Changes')

export const closedCommandTab = (panel: WorkerPanel): WorkerPanel => ({
  ...panel,
  command: null,
  view: panel.view === 'Command' ? 'Overview' : panel.view,
})

const coveredView = ({ open, view, coveredView: covered }: WorkerPanel) => {
  if (!open) {
    return null
  }

  return view === 'Preview' ? covered : view
}

const restoredView = ({ worker, command }: WorkerPanel, view: WorkerPanel['view']) =>
  (view === 'Worker' && worker === null) || (view === 'Command' && command === null)
    ? 'Overview'
    : view

export const openedPreview = (panel: WorkerPanel, preview: DockedPreview): WorkerPanel => ({
  ...panel,
  tray: null,
  open: true,
  view: 'Preview',
  preview,
  coveredView: coveredView(panel),
})

export const closedPreview = (panel: WorkerPanel): WorkerPanel => {
  if (panel.view !== 'Preview') {
    return { ...panel, preview: null, coveredView: null }
  }

  return panel.coveredView === null
    ? closedPanel(panel)
    : {
        ...panel,
        preview: null,
        coveredView: null,
        view: restoredView(panel, panel.coveredView),
      }
}

export const dockedPreview = (
  { preview }: WorkerPanel,
  pending: ThreadDetail['pendingQuestion'],
) => {
  if (preview === null || !pending) {
    return undefined
  }

  const question =
    preview.toolCallId === pending.toolCallId ? pending.questions[preview.question] : undefined

  const option = question?.options.find(({ label }) => label === preview.option)

  return question && option ? { preview, question, option } : undefined
}

export const shownPreview = (panel: WorkerPanel, pending: ThreadDetail['pendingQuestion']) =>
  panel.open && panel.view === 'Preview' ? dockedPreview(panel, pending) : undefined

export const showsTerminals = ({ open, view }: WorkerPanel) => open && view === 'Terminal'

export const coversCoordinator = ({ open, maximized }: WorkerPanel, overlaid: boolean) =>
  open && (maximized || overlaid)

export const shownWorker = ({ open, view, worker }: WorkerPanel) =>
  open && view === 'Worker' ? worker : null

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

export const cancelledResize = (panel: WorkerPanel): WorkerPanel =>
  panel.resize === null ? panel : { ...panel, width: panel.resize.width, resize: null }

export const workerProfilesOf = ({ workerProfiles = [] }: ThreadDetail) =>
  new Map(workerProfiles.map((profile) => [profile.id, profile]))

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
