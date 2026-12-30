import type { ThreadId } from '@harness/contracts/ids'
import { AsyncResult } from 'effect/reactivity'

import { liveSidebar, threadArgs } from './app-queries.ts'
import type { H, ThreadResult, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { intendedThread } from './app-thread-prefetch.ts'
import { ThreadPreviewCard } from './workspace/components/ThreadPreviewCard.ts'
import type { ThreadPreviewTarget } from './workspace/components/ThreadPreviewCard.ts'
import { shownPrompt } from './workspace/deletion-prompts.ts'
import { sidebarSelected } from './workspace/sidebar-order.ts'

type Queries = { readonly workspace: WorkspaceResult; readonly thread: ThreadResult }

const occupied = (model: AppModel) =>
  [
    model.overlaidSidebar,
    model.settings !== null,
    model.threadMenu !== null,
    model.threadRename !== null,
    model.groupMenu !== null,
    model.groupEditor !== null,
    model.viewMenu,
    model.projectMenu,
    model.projectOptions !== null,
    model.projectRename !== null,
    model.projectSource !== null,
    shownPrompt(model.deletions) !== null,
    model.usageDialogOpen,
    model.rail.resize !== null,
  ].includes(true)

const preparesAnother = (queries: Queries, state: AppModel, id: ThreadId) => {
  const intent = intendedThread(state, queries, state.selected)

  return intent !== null && intent !== id
}

export const previewTarget = (queries: Queries, state: AppModel): ThreadPreviewTarget | null => {
  const { workspace, thread } = queries
  const id = state.hoveredThread

  if (
    id === null ||
    !AsyncResult.isSuccess(workspace) ||
    workspace.value.reconnecting ||
    occupied(state) ||
    sidebarSelected(state, workspace.value.preview) === id ||
    preparesAnother(queries, state, id)
  ) {
    return null
  }

  const hovered = {
    ...workspace.value,
    threads: workspace.value.threads.filter((entry) => entry.id === id),
  }

  const [row] = liveSidebar(hovered, thread, state.selected, state.threadChanges).threads

  return row === undefined
    ? null
    : {
        thread: row,
        badge: state.pullRequestBadges[id] ?? null,
        read: threadArgs(id, state.threadGeneration, workspace.value.preview),
      }
}

export const threadPreviewCard = (h: H, queries: Queries, state: AppModel) =>
  ThreadPreviewCard(h, {
    key: 'thread-preview',
    props: { target: previewTarget(queries, state), now: state.sidebarNow },
    onEmit: { LeftRow: ({ id }) => AppMessage.LeftThreadRow({ id }) },
  })
