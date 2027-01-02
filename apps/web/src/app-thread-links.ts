import { groupLook } from '@harness/contracts/coordination'
import type { GroupLook } from '@harness/contracts/coordination'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { listedThread } from './app-queries.ts'
import type { WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import type { ThreadLinks } from './workspace/components/ThreadLink.ts'
import { deletingThread } from './workspace/thread-changes.ts'
import { isArchived, isWorker, pausedAtLimit, threadLabel } from './workspace/thread-summary.ts'

type LinkState = Pick<AppModel, 'threadChanges' | 'archives'>

const isLinkable = (thread: ThreadSummary) => !isWorker(thread) && !thread.starting

const linkableThread = (workspace: WorkspaceResult, id: ThreadId) => {
  const thread = listedThread(workspace, id)

  return thread && isLinkable(thread) ? thread : undefined
}

const projectThread = (
  workspace: WorkspaceResult,
  state: LinkState,
  from: ThreadId,
  id: ThreadId,
) => {
  const target = linkableThread(workspace, id)

  return target &&
    !deletingThread(state.threadChanges, id) &&
    linkableThread(workspace, from)?.project === target.project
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

type Links = ThreadLinks<typeof AppMessage.Type>

type Targets = Pick<Links, 'threads' | 'groups'>

const noTargets: Targets = { threads: {}, groups: {} }

const projectTargets = (
  workspace: WorkspaceResult,
  state: LinkState,
  project: string | undefined,
): Targets => {
  if (!AsyncResult.isSuccess(workspace) || project === undefined) {
    return noTargets
  }

  const live = !workspace.value.reconnecting && !workspace.waiting

  const linked = workspace.value.threads.filter(
    (thread) =>
      thread.project === project &&
      isLinkable(thread) &&
      !deletingThread(state.threadChanges, thread.id),
  )

  const groups: Record<string, GroupLook> = {}

  for (const { group } of linked) {
    const look = group && groupLook(group)

    if (look) {
      groups[group.id] = look
    }
  }

  return {
    groups,
    threads: Object.fromEntries(
      linked.map((thread) => {
        const { id, title, status, boardWait } = thread
        const archived = isArchived(thread, state.archives[id])

        return [
          id,
          {
            title,
            status,
            ...(boardWait && { boardWait }),
            ...(pausedAtLimit(thread) && { label: threadLabel(thread) }),
            archived,
            reachable: live && !archived,
          },
        ]
      }),
    ),
  }
}

type Resolved = LinkState & {
  readonly projects: Map<string | undefined, Targets>
  readonly links: Map<ThreadId, Links>
}

const keptLinks = 4

const resolved = new WeakMap<WorkspaceResult, Resolved>()

const resolvedLinks = (workspace: WorkspaceResult, { threadChanges, archives }: LinkState) => {
  const last = resolved.get(workspace)

  if (last?.threadChanges === threadChanges && last.archives === archives) {
    return last
  }

  const next: Resolved = { threadChanges, archives, projects: new Map(), links: new Map() }

  resolved.set(workspace, next)

  return next
}

const sharedTargets = (
  workspace: WorkspaceResult,
  { projects, ...state }: Resolved,
  from: ThreadId,
) => {
  const project = linkableThread(workspace, from)?.project
  const targets = projects.get(project) ?? projectTargets(workspace, state, project)

  projects.set(project, targets)

  return targets
}

export const threadLinks = (
  workspace: WorkspaceResult,
  state: LinkState,
  from: ThreadId,
): Links => {
  const known = resolvedLinks(workspace, state)

  const links = known.links.get(from) ?? {
    from,
    ...sharedTargets(workspace, known, from),
    pick: AppMessage.PickedThread,
  }

  known.links.delete(from)

  known.links.set(from, links)

  for (const oldest of [...known.links.keys()].slice(0, -keptLinks)) {
    known.links.delete(oldest)
  }

  return links
}
