import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'

import type { H } from './app-sheet.ts'
import { AppMessage, commandListFor } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { activeCommand } from './workspace/background-commands.ts'
import { commandTray } from './workspace/components/BackgroundCommands.ts'
import { composerPullRequest } from './workspace/components/PullRequestMark.ts'
import { taskPill } from './workspace/components/TaskList.ts'
import { commandBadge, workerBadge } from './workspace/components/WorkerBadges.ts'
import { workerTray } from './workspace/components/Workers.ts'
import type { WorkerActions } from './workspace/components/Workers.ts'
import { tasksLive } from './workspace/task-list.ts'
import { isSideChat } from './workspace/thread-summary.ts'
import { isActiveWorker, showsOverview, showsPullRequest } from './workspace/worker-panel.ts'

export const workerActions: WorkerActions<typeof AppMessage.Type> = {
  toggledTray: AppMessage.ToggledTray({ tray: 'Workers' }),
  openedWorker: (id) => AppMessage.OpenedWorker({ id }),
  openedOverview: AppMessage.OpenedWorkerOverview(),
  toggledFinished: (list) => AppMessage.ToggledFinished({ list }),
  focusedRow: (row) => AppMessage.FocusedOverviewRow({ row }),
  openedCommand: (target) => AppMessage.OpenedCommand({ target }),
  closedCommand: AppMessage.ClosedCommandTab(),
  pickedPreview: (preview) => AppMessage.PickedPreview({ preview }),
  closedPreview: AppMessage.ClosedPreview(),
  deletedCommand: (id, target) => AppMessage.RequestedCommandDeletion({ id, target }),
  retriedCommands: AppMessage.RetriedCommands(),
  toggledCommands: AppMessage.ToggledTray({ tray: 'Commands' }),
  closedTab: AppMessage.ClosedWorkerTab(),
  closedPanel: AppMessage.ClosedWorkerPanel(),
  toggledMaximized: AppMessage.ToggledWorkerPanelSize(),
  startedResize: (x, pointer) => AppMessage.StartedPanelResize({ x, pointer }),
  movedResize: (x, pointer) => AppMessage.MovedPanelResize({ x, pointer }),
  cancelledResize: AppMessage.CancelledPanelResize(),
  nudgedWidth: (steps) => AppMessage.NudgedPanelWidth({ steps }),
}

const commandSlots = (h: H, thread: ThreadDetail, state: AppModel, live: boolean) => {
  const { workerPanel: panel, sidebarNow: now } = state
  const list = commandListFor(state, thread.id)

  if (list === null) {
    return {}
  }

  const commands = list.commands.filter(activeCommand)

  if (commands.length === 0) {
    return {}
  }

  return panel.tray === 'Commands'
    ? { tray: commandTray(h, { list, panel, now, live }, commands, workerActions) }
    : { commands: commandBadge(h, commands.length, workerActions) }
}

const pullRequestPill = (h: H, { id, coordinator }: ThreadDetail, state: AppModel) => {
  const hidden = coordinator !== undefined || showsPullRequest(state.workerPanel)
  const badge = hidden ? undefined : state.pullRequestBadges[id]

  return (
    badge &&
    composerPullRequest(h, badge, AppMessage.OpenedPullRequestView({ view: 'PullRequest' }))
  )
}

export const composerTasks = (h: H, thread: ThreadDetail, { workerPanel }: AppModel) => {
  const shown =
    thread.archivedAt === undefined &&
    (isSideChat(thread) || (tasksLive(thread) && !showsOverview(workerPanel)))

  return shown && taskPill(h, thread)
}

export const activitySlots = (
  h: H,
  thread: ThreadDetail,
  workers: ReadonlyArray<ThreadSummary>,
  state: AppModel,
  live: boolean,
) => {
  if (thread.archivedAt !== undefined) {
    return { pullRequest: undefined, badge: undefined, commands: undefined, tray: undefined }
  }

  const pullRequest = pullRequestPill(h, thread, state)

  const { workerPanel: panel, sidebarNow: now } = state
  const { commands, tray } = commandSlots(h, thread, state, live)

  if (!workers.some(isActiveWorker)) {
    return { pullRequest, badge: undefined, commands, tray }
  }

  return panel.tray === 'Workers'
    ? {
        pullRequest,
        badge: undefined,
        commands,
        tray: workerTray(h, workers, panel, now, workerActions),
      }
    : { pullRequest, badge: workerBadge(h, workers, workerActions), commands, tray }
}
