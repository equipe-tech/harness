import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import { chatThread } from './app-chat-thread.ts'
import { threadCommandContext, threadCommands } from './app-commands.ts'
import { selectedId } from './app-queries.ts'
import { composerThread } from './app-sheet.ts'
import type { AppScope } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { failedItems } from './workspace/bulk-threads.ts'
import { commandMessage } from './workspace/composer-commands.ts'
import { shownPrompt } from './workspace/deletion-prompts.ts'
import { coversThread } from './workspace/inbox.ts'
import {
  lifecyclePanelBatch,
  showsLifecycleLine,
  visibleLifecycleBatch,
} from './workspace/lifecycle-outcome.ts'
import { listsPullRequests } from './workspace/pull-request-list.ts'
import { shownMergePrompt } from './workspace/pull-request-state.ts'
import { describedGroup } from './workspace/sidebar-groups.ts'
import { showsSidebarOverlay } from './workspace/sidebar-rail.ts'
import { closingTerminal } from './workspace/terminal-panel.ts'
import { isRunning, isSideChat } from './workspace/thread-summary.ts'
import {
  coversCoordinator,
  focusedSideChat,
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

const openLayers = (model: AppModel) => [
  model.palette !== null,
  model.threadOptions,
  model.threadMenu !== null,
  model.modelMenu !== null,
  shownPrompt(model.deletions) !== null,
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

const dismissibleLifecycle = (model: AppModel) => {
  const batch = visibleLifecycleBatch(model)

  if (batch && showsLifecycleLine(batch)) {
    return triages(model) ? null : batch
  }

  return lifecyclePanelBatch(model)
}

const threadEscape = (model: AppModel, thread: ThreadDetail | undefined) => {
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

export const escapeMessage = (model: AppModel, thread: ThreadDetail | undefined) => {
  if (openLayers(model).includes(true)) {
    return undefined
  }

  const lifecycle = dismissibleLifecycle(model)

  if (lifecycle && model.settings === null) {
    return AppMessage.DismissedLifecycle({ request: lifecycle.request })
  }

  const failed = model.bulkRuns.findLast((run) => failedItems(run).length > 0)

  if (failed !== undefined) {
    return AppMessage.DismissedBulkThreads({ request: failed.request })
  }

  if (dismissesSidebar(model)) {
    return AppMessage.PressedEscape()
  }

  return threadEscape(model, thread)
}
