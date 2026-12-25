import type { ThreadId } from '@harness/contracts/ids'
import { AsyncResult } from 'effect/reactivity'

import { listedThread } from './app-queries.ts'
import type { WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { deletingThread } from './workspace/thread-changes.ts'
import { isArchived, isWorker } from './workspace/thread-summary.ts'

const listedCoordinator = (workspace: WorkspaceResult, id: ThreadId) => {
  const thread = listedThread(workspace, id)

  return thread && !isWorker(thread) && !thread.starting ? thread : undefined
}

const projectThread = (
  workspace: WorkspaceResult,
  state: AppModel,
  from: ThreadId,
  id: ThreadId,
) => {
  const target = listedCoordinator(workspace, id)

  return target &&
    !deletingThread(state.threadChanges, id) &&
    listedCoordinator(workspace, from)?.project === target.project
    ? target
    : undefined
}

export const linkedThread = (
  workspace: WorkspaceResult,
  state: AppModel,
  from: ThreadId,
  id: ThreadId,
) => {
  if (
    !AsyncResult.isSuccess(workspace) ||
    workspace.value.reconnecting ||
    workspace.waiting ||
    from === id
  ) {
    return
  }

  const target = projectThread(workspace, state, from, id)

  return target && { archived: isArchived(target, state.archives[id]) }
}

export const threadLinks =
  (workspace: WorkspaceResult, state: AppModel, from: ThreadId) => (id: ThreadId) => {
    const target = projectThread(workspace, state, from, id)

    if (!target) {
      return undefined
    }

    const { title, status } = target
    const archived = isArchived(target, state.archives[id])
    const reachable = !archived && linkedThread(workspace, state, from, id) !== undefined

    return {
      title,
      status,
      archived,
      ...(reachable && { picked: AppMessage.PickedThread({ id, from }) }),
    }
  }
