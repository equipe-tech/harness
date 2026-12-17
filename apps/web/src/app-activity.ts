import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'

import type { H } from './app-sheet.ts'
import { AppMessage, commandListFor } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { activeCommand } from './workspace/background-commands.ts'
import { commandTray } from './workspace/components/BackgroundCommands.ts'
import { commandBadge, workerBadge, workerTray } from './workspace/components/Workers.ts'
import type { WorkerActions } from './workspace/components/Workers.ts'
import { isActiveWorker } from './workspace/worker-panel.ts'

export const workerActions: WorkerActions<typeof AppMessage.Type> = {
  toggledTray: AppMessage.ToggledWorkerTray(),
  openedWorker: (id) => AppMessage.OpenedWorker({ id }),
  openedOverview: AppMessage.OpenedWorkerOverview(),
  openedCommand: (target) => AppMessage.OpenedCommand({ target }),
  closedCommand: AppMessage.ClosedCommandTab(),
  deletedCommand: (id, target) => AppMessage.RequestedCommandDeletion({ id, target }),
  retriedCommands: AppMessage.RetriedCommands(),
  toggledCommands: AppMessage.ToggledCommandTray(),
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

export const activitySlots = (
  h: H,
  thread: ThreadDetail,
  workers: ReadonlyArray<ThreadSummary>,
  state: AppModel,
  live: boolean,
) => {
  if (thread.archivedAt !== undefined) {
    return { badge: undefined, commands: undefined, tray: undefined }
  }

  const { workerPanel: panel, sidebarNow: now } = state
  const { commands, tray } = commandSlots(h, thread, state, live)

  if (!workers.some(isActiveWorker)) {
    return { badge: undefined, commands, tray }
  }

  return panel.tray === 'Workers'
    ? { badge: undefined, commands, tray: workerTray(h, workers, panel, now, workerActions) }
    : { badge: workerBadge(h, workers, workerActions), commands, tray }
}
