import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import { chatThread } from './app-chat-thread.ts'
import { threadCommandContext, threadCommands } from './app-commands.ts'
import { selectedId } from './app-queries.ts'
import { composerThread } from './app-sheet.ts'
import type { AppScope, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { commandMessage } from './workspace/composer-commands.ts'
import { shownPrompt } from './workspace/deletion-prompts.ts'
import { showsRoomLoss } from './workspace/ended-rooms.ts'
import { coversThread } from './workspace/inbox.ts'
import { lifecycleLineBatch } from './workspace/lifecycle-outcome.ts'
import { listsPullRequests } from './workspace/pull-request-list.ts'
import { shownMergePrompt } from './workspace/pull-request-state.ts'
import { onScreenRoom } from './workspace/room-panel.ts'
import { describedGroup } from './workspace/sidebar-groups.ts'
import { sidebarPanel } from './workspace/sidebar-panel.ts'
import { showsSidebarOverlay, showsWorkspaceSidebar } from './workspace/sidebar-rail.ts'
import { closingTerminal } from './workspace/terminal-panel.ts'
import { isRunning, isSideChat } from './workspace/thread-summary.ts'
import {
  composerOwner,
  coversCoordinator,
  focusedSideChat,
  shownSideChat,
  showsPullRequest,
  showsTerminals,
} from './workspace/worker-panel.ts'

const showsPullRequestMenu = ({ pullRequests, selected, workerPanel }: AppModel) =>
  pullRequests.menu?.id === selected && workerPanel.open && workerPanel.view === 'Overview'

const listsPulls = (model: AppModel) =>
  model.selected !== null && listsPullRequests(model, model.selected)

const editsPullRequest = (model: AppModel) => {
  const {
    workerPanel,
    pullRequests: { page },
  } = model

  return (
    showsPullRequest(workerPanel) &&
    !listsPulls(model) &&
    (page.popover !== null ||
      (workerPanel.view === 'Changes' ? page.selection !== null : page.reply !== null))
  )
}

export const openLayers = (model: AppModel) => [
  model.palette !== null,
  model.threadOptions,
  model.threadMenu !== null,
  model.modelMenu !== null,
  shownPrompt(model.deletions) !== null,
  showsRoomLoss(model.rooms.loss),
  onScreenRoom(model) !== null && (model.rooms.menu !== null || model.rooms.turningOff !== null),
  showsTerminals(model.workerPanel) && closingTerminal(model.terminals) !== undefined,
  shownMergePrompt(model) !== null,
  showsPullRequestMenu(model),
  editsPullRequest(model),
  model.projectMenu,
  model.groupMenu !== null,
  describedGroup(model.groupEditor) !== null,
  model.projectSource !== null,
  model.projectOptions !== null,
  model.rail.resize !== null,
  model.workerPanel.resize !== null,
]

const showsStash = ({ stash: { open }, composing, selected, workerPanel }: AppModel) => {
  if (open?._tag !== 'Thread') {
    return open !== null && (composing || selected === null)
  }

  return !composing && (open.id === selected || open.id === shownSideChat(workerPanel)?.id)
}

const runsOnScreen = (model: AppModel, thread: ThreadDetail) =>
  isRunning(thread) &&
  !coversThread(model) &&
  (isSideChat(thread) || !coversCoordinator(model.workerPanel, model.overlaidPanel))

const dismissesSidebar = (model: AppModel) =>
  model.groupEditor !== null ||
  model.groupError !== null ||
  model.selection !== null ||
  showsSidebarOverlay(model)

const triages = (model: AppModel) => model.view === 'Inbox' && !coversThread(model)

const dismissibleSidebarPanel = (model: AppModel, workspace: WorkspaceResult | undefined) => {
  if (!workspace || !showsWorkspaceSidebar(model, workspace)) {
    return undefined
  }

  const panel = sidebarPanel(model)

  if (panel.kind === 'Lifecycle') {
    return AppMessage.DismissedLifecycle({ request: panel.batch.request })
  }

  return panel.failures
    ? AppMessage.DismissedBulkThreads({ request: panel.failures.run.request })
    : undefined
}

const threadEscape = (model: AppModel, thread: ThreadDetail | undefined) => {
  if (composerOwner(model.workerPanel) === 'Room') {
    return undefined
  }

  if (model.preferences.escapeStopsRun && thread !== undefined && runsOnScreen(model, thread)) {
    return commandMessage(threadCommands, threadCommandContext(thread, model), 'stop')
  }

  return triages(model) && !model.usageDialogOpen && focusedSideChat(model.workerPanel) === null
    ? AppMessage.OpenedInbox()
    : undefined
}

export const focusedChat = ({ model, props, queries }: AppScope) => {
  const side = focusedSideChat(model.workerPanel)
  const selected = side?.id ?? selectedId(queries.workspace, model, props.selected) ?? null
  const state = { ...model, selected }
  const thread = side ? chatThread({ model, queries }, side.id) : queries.thread

  return { state, thread: composerThread(queries.workspace, thread, state) }
}

export const escapeMessage = (
  model: AppModel,
  thread: ThreadDetail | undefined,
  workspace?: WorkspaceResult,
) => {
  if (openLayers(model).includes(true)) {
    return undefined
  }

  if (showsStash(model)) {
    return AppMessage.ClosedStash()
  }

  if (model.rooms.loss !== null) {
    return AppMessage.ClosedRoomLoss({ sequence: model.groupSequence })
  }

  const line = lifecycleLineBatch(model)

  if (line && !triages(model)) {
    return AppMessage.DismissedLifecycle({ request: line.request })
  }

  const panel = dismissibleSidebarPanel(model, workspace)

  if (panel) {
    return panel
  }

  if (dismissesSidebar(model)) {
    return AppMessage.PressedEscape()
  }

  return threadEscape(model, thread)
}
