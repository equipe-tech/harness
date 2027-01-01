import { ThreadId, ToolCallId } from '@harness/contracts/ids'
import { RoomSummary } from '@harness/contracts/room'
import type { ThreadDetail, ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Function, Record, Schema } from 'effect'

import { CommandTarget } from './background-commands.ts'
import { FinishedList } from './finished-fold.ts'
import { isSideChat, isWorker } from './thread-summary.ts'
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
  'SideChat',
  'Room',
  'Participants',
])

const ShownSideChat = Schema.Struct({ id: ThreadId, parent: ThreadId })

const ChatOwner = Schema.Literals(['Parent', 'Side'])

export const ComposerOwner = Schema.Literals([...ChatOwner.literals, 'Room'])

const SidePlace = Schema.Struct({
  id: ThreadId,
  composer: ChatOwner,
  shown: Schema.Boolean,
})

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
  sideChat: Schema.NullOr(ShownSideChat),
  room: Schema.NullOr(RoomSummary),
  composer: ComposerOwner,
  claimsFocus: Schema.Boolean,
  sidePlaces: Schema.Record(Schema.String, SidePlace),
  participants: Schema.NullOr(ThreadId),
  leftParticipants: Schema.Array(ThreadId),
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
  sideChat: null,
  room: null,
  composer: 'Parent',
  claimsFocus: false,
  sidePlaces: {},
  participants: null,
  leftParticipants: [],
}

const withoutPlace = ({ sidePlaces, sideChat }: WorkerPanel) => {
  if (sideChat === null) {
    return sidePlaces
  }

  const { [sideChat.parent]: _left, ...places } = sidePlaces

  return places
}

const chatOwner = (panel: WorkerPanel): typeof ChatOwner.Type =>
  focusedSideChat(panel) === null ? 'Parent' : 'Side'

export const composerOwner = (panel: WorkerPanel): typeof ComposerOwner.Type =>
  panel.composer === 'Room' && shownRoom(panel) !== null ? 'Room' : chatOwner(panel)

const leftPlaces = (panel: WorkerPanel) => {
  const { sideChat, sidePlaces } = panel

  return sideChat === null
    ? sidePlaces
    : {
        ...sidePlaces,
        [sideChat.parent]: {
          id: sideChat.id,
          composer: chatOwner(panel),
          shown: shownSideChat(panel) !== null,
        },
      }
}

export const shownParticipants = ({ open, view, participants }: WorkerPanel) =>
  open && view === 'Participants' ? participants : null

const withoutParticipants = ({ participants, leftParticipants }: WorkerPanel) =>
  leftParticipants.filter((conversation) => conversation !== participants)

const keptParticipants = (panel: WorkerPanel) => {
  const shown = shownParticipants(panel)

  return shown === null ? withoutParticipants(panel) : [...withoutParticipants(panel), shown]
}

export const openedParticipants = (panel: WorkerPanel, participants: ThreadId): WorkerPanel => ({
  ...panel,
  tray: null,
  open: true,
  view: 'Participants',
  participants,
})

export const closedPanel = (panel: WorkerPanel): WorkerPanel => ({
  ...closedWorkerPanel,
  width: panel.width,
  splitDiff: panel.splitDiff,
  sidePlaces: leftPlaces(panel),
  leftParticipants: keptParticipants(panel),
})

export const dismissedPanel = (panel: WorkerPanel): WorkerPanel => ({
  ...closedPanel(panel),
  tray: panel.tray,
  sidePlaces: withoutPlace(panel),
  leftParticipants: withoutParticipants(panel),
})

const rememberedPanel = (panel: WorkerPanel, parent: ThreadId | null) => {
  const closed = closedPanel(panel)
  const place = parent === null ? undefined : closed.sidePlaces[parent]

  return {
    place,
    remembered: parent && place ? { ...closed, sideChat: { id: place.id, parent } } : closed,
  }
}

export const returnedPanel = (
  panel: WorkerPanel,
  parent: ThreadId | null,
  {
    overlaid,
    waiting,
    room,
  }: {
    readonly overlaid: boolean
    readonly waiting: boolean
    readonly room?: RoomSummary | null
  },
): WorkerPanel => {
  const { place, remembered } = rememberedPanel(panel, parent)

  if (overlaid) {
    return remembered
  }

  if (room) {
    return { ...remembered, open: true, view: 'Room', room, focusedRow: panel.focusedRow }
  }

  if (parent && remembered.leftParticipants.includes(parent)) {
    return openedParticipants(remembered, parent)
  }

  return place?.shown
    ? {
        ...remembered,
        open: true,
        view: 'SideChat',
        composer: waiting ? 'Parent' : place.composer,
      }
    : remembered
}

export const parentOwned = (panel: WorkerPanel): WorkerPanel => ({
  ...panel,
  composer: 'Parent',
  claimsFocus: false,
})

export const openedSideChat = (
  panel: WorkerPanel,
  sideChat: typeof ShownSideChat.Type,
): WorkerPanel => ({
  ...panel,
  tray: null,
  open: true,
  view: 'SideChat',
  sideChat,
  composer: 'Side',
  claimsFocus: true,
})

export const openedSideChats = (panel: WorkerPanel): WorkerPanel => ({
  ...panel,
  tray: null,
  open: true,
  view: 'SideChat',
  ...(panel.sideChat !== null && { composer: 'Side', claimsFocus: true }),
})

export const leftSideChat = (panel: WorkerPanel, id: ThreadId): WorkerPanel => {
  const left = panel.sideChat?.id === id

  const sidePlaces = Record.filter(
    left ? withoutPlace(panel) : panel.sidePlaces,
    (place) => place.id !== id,
  )

  return left
    ? { ...withoutSideOwner(panel), sideChat: null, sidePlaces }
    : { ...panel, sidePlaces }
}

export const returnedSideChat = (
  panel: WorkerPanel,
  sideChat: typeof ShownSideChat.Type,
): WorkerPanel =>
  panel.open && panel.view === 'SideChat' && panel.sideChat === null
    ? { ...panel, sideChat }
    : panel

const withoutSideOwner = (panel: WorkerPanel) =>
  panel.composer === 'Room' ? panel : parentOwned(panel)

export const shownSideChat = ({ open, view, sideChat }: WorkerPanel) =>
  open && view === 'SideChat' ? sideChat : null

export const openedRoom = (panel: WorkerPanel, { project, group }: RoomSummary): WorkerPanel => ({
  ...panel,
  tray: null,
  open: true,
  view: 'Room',
  room: { project, group },
  focusedRow: null,
  maximized: false,
  composer: 'Room',
  claimsFocus: false,
})

export const shownRoom = ({ open, view, room }: WorkerPanel) =>
  open && view === 'Room' ? room : null

export const leftRoom = (panel: WorkerPanel): WorkerPanel => {
  if (panel.room === null) {
    return panel
  }

  const next = panel.composer === 'Room' ? parentOwned(panel) : panel

  return {
    ...next,
    room: null,
    ...(panel.view === 'Room' && { open: false, view: 'Overview', maximized: false }),
    ...(panel.coveredView === 'Room' && { coveredView: null }),
  }
}

export const leftParent = (panel: WorkerPanel, parent: ThreadId): WorkerPanel => {
  const { [parent]: _left, ...sidePlaces } = panel.sidePlaces

  return panel.sideChat?.parent === parent
    ? { ...withoutSideOwner(panel), sideChat: null, sidePlaces }
    : { ...panel, sidePlaces }
}

export const threadComposerOwner = (thread: ThreadDetail): typeof ComposerOwner.Type =>
  isSideChat(thread) ? 'Side' : 'Parent'

export const composerFocus = (panel: WorkerPanel, owner: typeof ComposerOwner.Type) => {
  const owns = composerOwner(panel) === owner

  return { owns, claims: owner !== 'Parent' && owns && panel.claimsFocus }
}

export const focusedSideChat = (panel: WorkerPanel) =>
  panel.composer === 'Side' ? shownSideChat(panel) : null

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

const rankedWorkers = (
  threads: Workspace['threads'],
  { id: parent, workers: order }: ThreadDetail,
): ReadonlyArray<ThreadSummary> => {
  const workers = threads.filter((thread) => thread.coordinator === parent && isWorker(thread))

  if (workers.length < 2 || order === undefined) {
    return workers
  }

  const ranks = new Map(order.map((id, rank) => [id, rank]))

  return workers.sort(
    (left, right) => (ranks.get(left.id) ?? order.length) - (ranks.get(right.id) ?? order.length),
  )
}

const rankings = Function.memoize(
  (_threads: Workspace['threads']) => new Map<string, ReadonlyArray<ThreadSummary>>(),
)

export const workersOf = ({ threads }: Workspace, coordinator: ThreadDetail) => {
  const ranked = rankings(threads)
  const key = [coordinator.id, ...(coordinator.workers ?? [])].join(' ')
  const workers = ranked.get(key) ?? rankedWorkers(threads, coordinator)

  ranked.set(key, workers)

  return workers
}

export const isActiveWorker = ({ status }: ThreadSummary) =>
  status === 'Running' || status === 'Waiting'
