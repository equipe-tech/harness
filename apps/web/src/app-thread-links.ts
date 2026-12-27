import type { ThreadGroupIcon } from '@harness/contracts/coordination'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { listedThread } from './app-queries.ts'
import type { WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import type { ThreadLinks } from './workspace/components/ThreadLink.ts'
import { deletingThread } from './workspace/thread-changes.ts'
import { isArchived, isWorker } from './workspace/thread-summary.ts'

type LinkState = Pick<AppModel, 'threadChanges' | 'archives'>

const isCoordinator = (thread: ThreadSummary) => !isWorker(thread) && !thread.starting

const listedCoordinator = (workspace: WorkspaceResult, id: ThreadId) => {
  const thread = listedThread(workspace, id)

  return thread && isCoordinator(thread) ? thread : undefined
}

const projectThread = (
  workspace: WorkspaceResult,
  state: LinkState,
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
  state: LinkState,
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

const linkedTargets = (workspace: WorkspaceResult, state: LinkState, from: ThreadId) => {
  const project = listedCoordinator(workspace, from)?.project

  if (!AsyncResult.isSuccess(workspace) || project === undefined) {
    return { threads: {}, groups: {} }
  }

  const live = !workspace.value.reconnecting && !workspace.waiting

  const linked = workspace.value.threads.filter(
    (thread) =>
      thread.project === project &&
      isCoordinator(thread) &&
      !deletingThread(state.threadChanges, thread.id),
  )

  const groups: Record<string, ThreadGroupIcon> = {}

  for (const { group } of linked) {
    if (group?.icon) {
      groups[group.id] = group.icon
    }
  }

  return {
    groups,
    threads: Object.fromEntries(
      linked.map((thread) => {
        const { id, title, status } = thread
        const archived = isArchived(thread, state.archives[id])

        return [id, { title, status, archived, reachable: live && !archived && id !== from }]
      }),
    ),
  }
}

type Links = ThreadLinks<typeof AppMessage.Type>

const resolved = new WeakMap<WorkspaceResult, LinkState & { readonly links: Links }>()

export const threadLinks = (
  workspace: WorkspaceResult,
  { threadChanges, archives }: LinkState,
  from: ThreadId,
): Links => {
  const last = resolved.get(workspace)

  if (
    last?.links.from === from &&
    last.threadChanges === threadChanges &&
    last.archives === archives
  ) {
    return last.links
  }

  const targets = linkedTargets(workspace, { threadChanges, archives }, from)
  const links = { from, ...targets, pick: AppMessage.PickedThread }

  resolved.set(workspace, { threadChanges, archives, links })

  return links
}
