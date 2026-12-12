import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'

import type { H } from './app-sheet.ts'
import { commandListFor } from './app-state.ts'
import type { AppMessage, AppModel } from './app-state.ts'
import { activeCommand } from './workspace/background-commands.ts'
import { commandTray } from './workspace/components/BackgroundCommands.ts'
import { commandBadge, workerBadge, workerTray } from './workspace/components/Workers.ts'
import type { WorkerActions } from './workspace/components/Workers.ts'
import { isActiveWorker } from './workspace/worker-panel.ts'

type Actions = WorkerActions<typeof AppMessage.Type>

const commandSlots = (
  h: H,
  thread: ThreadDetail,
  state: AppModel,
  live: boolean,
  actions: Actions,
) => {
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
    ? { tray: commandTray(h, { list, panel, now, live }, commands, actions) }
    : { commands: commandBadge(h, commands.length, actions) }
}

export const activitySlots = (
  h: H,
  thread: ThreadDetail,
  workers: ReadonlyArray<ThreadSummary>,
  state: AppModel,
  live: boolean,
  actions: Actions,
) => {
  if (thread.archivedAt !== undefined) {
    return { badge: undefined, commands: undefined, tray: undefined }
  }

  const { workerPanel: panel, sidebarNow: now } = state
  const { commands, tray } = commandSlots(h, thread, state, live, actions)

  if (!workers.some(isActiveWorker)) {
    return { badge: undefined, commands, tray }
  }

  return panel.tray === 'Workers'
    ? { badge: undefined, commands, tray: workerTray(h, workers, panel, now, actions) }
    : { badge: workerBadge(h, workers, actions), commands, tray }
}
