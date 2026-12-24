import type { ThreadId } from '@harness/contracts/ids'
import type {
  ThreadDetail,
  ThreadSummary,
  Workspace,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import { Equal, Order } from 'effect'
import { AsyncResult } from 'effect/reactivity'

import { detailArgs, filesArgs } from './app-pull-request-queries.ts'
import type { ThreadResult, WorkspaceResult } from './app-sheet.ts'
import { isComposing } from './app-sheet.ts'
import type { AppModel } from './app-state.ts'
import { GetDiffFiles } from './queries/GetDiffFiles.ts'
import { GetInboxPreviews } from './queries/GetInboxPreviews.ts'
import { GetNewChat } from './queries/GetNewChat.ts'
import { GetPullRequestDetail } from './queries/GetPullRequestDetail.ts'
import { GetRecentThread } from './queries/GetRecentThread.ts'
import { GetThread } from './queries/GetThread.ts'
import { ListSkills } from './queries/ListSkills.ts'
import { fileSearchDebounce, SearchFiles } from './queries/SearchFiles.ts'
import { WatchWorkspace } from './queries/WatchWorkspace.ts'
import { fileQuery } from './workspace/file-mentions.ts'
import { attentionQueue, sidebarLists } from './workspace/sidebar-order.ts'
import { listsSkills } from './workspace/skill-mentions.ts'
import { changedWorkspace, deletingThread } from './workspace/thread-changes.ts'
import { failureSeen, newerActivity } from './workspace/thread-read.ts'
import { activeCoordinator } from './workspace/thread-summary.ts'
import { shownWorker } from './workspace/worker-panel.ts'

export const listedThread = (
  workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError>,
  id: string | null,
) =>
  AsyncResult.isSuccess(workspace)
    ? workspace.value.threads.find((thread) => thread.id === id)
    : undefined

export const startingThread = (
  { workspace, thread }: { readonly workspace: WorkspaceResult; readonly thread: ThreadResult },
  id: ThreadId,
) =>
  AsyncResult.isSuccess(thread) && thread.value.id === id
    ? thread.value.starting === true
    : listedThread(workspace, id)?.starting === true

export const threadListed = (
  workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError>,
  id: ThreadId | null,
) => listedThread(workspace, id) !== undefined

export const defaultThread = (workspace: Workspace, changes: AppModel['threadChanges']) =>
  workspace.threads.find(
    (thread) => activeCoordinator(thread) && !deletingThread(changes, thread.id),
  )?.id

export const selectedId = (
  workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError>,
  { selected, created, threadChanges }: Pick<AppModel, 'selected' | 'created' | 'threadChanges'>,
  initial: ThreadId | null,
) => {
  if (!AsyncResult.isSuccess(workspace)) {
    return undefined
  }

  const deleted = threadChanges.filter((change) => change.edit._tag === 'Delete' && !change.sending)

  if (
    selected !== null &&
    !deletingThread(deleted, selected) &&
    (selected === created || threadListed(workspace, selected))
  ) {
    return selected
  }

  return (
    (!deletingThread(deleted, initial) ? listedThread(workspace, initial)?.id : undefined) ??
    defaultThread(workspace.value, deleted)
  )
}

export const titledWorkspace = (
  workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError>,
  { threadChanges, selected, deletion }: AppModel,
) => {
  if (threadChanges.length === 0) {
    return workspace
  }

  const titles = threadChanges.filter(
    ({ id, edit }) => edit._tag === 'Rename' && (id === selected || id === deletion?.id),
  )

  return titles.length === 0
    ? workspace
    : AsyncResult.map(workspace, (value) => changedWorkspace(value, titles))
}

export const deletionThread = (
  workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError>,
  prompt: AppModel['deletion'],
) =>
  (prompt !== null &&
    AsyncResult.isSuccess(workspace) &&
    workspace.value.threads.find(({ id }) => id === prompt.id)) || {
    title: 'This thread',
    status: 'Idle' as const,
  }

export const shownThread = (thread: AsyncResult.AsyncResult<ThreadDetail, WorkspaceError>) =>
  AsyncResult.isSuccess(thread) ? thread.value.id : null

const hasNoThreads = (workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError>) =>
  AsyncResult.isSuccess(workspace) &&
  !workspace.value.preview &&
  !workspace.value.threads.some((thread) => activeCoordinator(thread))

type Selection = {
  readonly model: AppModel
  readonly props: { readonly selected: ThreadId | null }
  readonly queries: { readonly workspace: WorkspaceResult }
}

export const threadArgs = (id: ThreadId, generation: number, preview = false) => ({
  id,
  preview,
  ...(generation > 0 && { generation }),
})

const selectedThread = ({ model, props, queries: { workspace } }: Selection) => {
  const id = selectedId(workspace, model, props.selected)

  return id !== undefined &&
    AsyncResult.isSuccess(workspace) &&
    !isComposing(workspace, model.composing, id)
    ? threadArgs(id, model.threadGeneration, workspace.value.preview)
    : undefined
}

export const workspaceQueries = {
  workspace: { query: WatchWorkspace, args: () => ({}) },
  projects: {
    query: GetNewChat,
    args: ({
      queries,
    }: {
      readonly queries: { readonly workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError> }
    }) => (hasNoThreads(queries.workspace) ? {} : undefined),
  },
  thread: {
    query: GetThread,
    dropPrevious: true as const,
    restore: false as const,
    args: selectedThread,
  },
  recentThread: {
    query: GetRecentThread,
    dropPrevious: true as const,
    restore: false as const,
    args: (scope: Selection & { readonly queries: { readonly thread: ThreadResult } }) => {
      if (!AsyncResult.isInitial(scope.queries.thread)) {
        return undefined
      }

      const selected = selectedThread(scope)

      return selected && !selected.preview && threadListed(scope.queries.workspace, selected.id)
        ? { id: selected.id, navigation: scope.model.manualNavigation }
        : undefined
    },
  },
  worker: {
    query: GetThread,
    dropPrevious: true as const,
    restore: false as const,
    args: ({ model, props, queries }: Selection) => {
      const id = shownWorker(model.workerPanel)
      const workspace = queries.workspace

      if (id === null || !AsyncResult.isSuccess(workspace)) {
        return undefined
      }

      const coordinator = selectedId(workspace, model, props.selected)
      const worker = workspace.value.threads.find((thread) => thread.id === id)

      return worker?.coordinator !== undefined && worker.coordinator === coordinator
        ? { id, preview: workspace.value.preview }
        : undefined
    },
  },
  pullRequestDetail: {
    query: GetPullRequestDetail,
    restore: false as const,
    args: (scope: Selection) =>
      detailArgs(scope, selectedId(scope.queries.workspace, scope.model, scope.props.selected)),
  },
  diffFiles: {
    query: GetDiffFiles,
    dropPrevious: true as const,
    restore: false as const,
    args: (scope: Selection) =>
      filesArgs(scope, selectedId(scope.queries.workspace, scope.model, scope.props.selected)),
  },
  inboxPreviews: {
    query: GetInboxPreviews,
    args: (scope: QueueScope) => previewArgs(scope),
  },
  files: {
    query: SearchFiles,
    dropPrevious: true as const,
    debounce: fileSearchDebounce,
    args: ({
      model,
      queries,
    }: {
      readonly model: AppModel
      readonly queries: {
        readonly thread: AsyncResult.AsyncResult<ThreadDetail, WorkspaceError>
      }
    }) => threadFileSearch(model, queries.thread),
  },
  skills: {
    query: ListSkills,
    dropPrevious: true as const,
    args: ({
      model,
      queries,
    }: {
      readonly model: AppModel
      readonly queries: {
        readonly thread: AsyncResult.AsyncResult<ThreadDetail, WorkspaceError>
      }
    }) => threadSkillList(model, queries.thread),
  },
}

type QueueScope = {
  readonly model: AppModel
  readonly props: { readonly selected: ThreadId | null }
  readonly queries: { readonly workspace: WorkspaceResult; readonly thread: ThreadResult }
}

export const triageQueue = ({ model, props, queries: { workspace, thread } }: QueueScope) => {
  if (!AsyncResult.isSuccess(workspace)) {
    return []
  }

  const selected = selectedId(workspace, model, props.selected) ?? null
  const shown = liveSidebar(workspace.value, thread, selected, model.threadChanges)

  return attentionQueue(sidebarLists(shown, model.archives).live, model.keptResult)
}

const previewArgs = (scope: QueueScope) => {
  const { model, queries } = scope

  if (
    (!model.inboxOpen && model.view !== 'Inbox') ||
    !AsyncResult.isSuccess(queries.workspace) ||
    queries.workspace.value.preview
  ) {
    return undefined
  }

  const keys = triageQueue(scope)
    .flatMap(({ id, alert }) =>
      alert && alert.kind !== 'Failed' ? [{ id, kind: alert.kind, sequence: alert.sequence }] : [],
    )
    .sort((left, right) => Order.String(left.id, right.id))

  return keys.length > 0 ? { keys } : undefined
}

const threadSkillList = (
  model: Pick<AppModel, 'drafts' | 'preferences'>,
  thread: AsyncResult.AsyncResult<ThreadDetail, WorkspaceError>,
) => {
  const id = shownThread(thread)
  const draft = id === null ? undefined : model.drafts[id]

  return id !== null &&
    draft !== undefined &&
    listsSkills(draft, model.preferences.skillsInSlashMenu)
    ? { scope: { _tag: 'Thread' as const, id } }
    : undefined
}

const threadFileSearch = (
  model: Pick<AppModel, 'drafts'>,
  thread: AsyncResult.AsyncResult<ThreadDetail, WorkspaceError>,
) => {
  const id = shownThread(thread)
  const draft = id === null ? undefined : model.drafts[id]
  const query = draft && fileQuery(draft)

  return id === null || query === undefined
    ? undefined
    : { scope: { _tag: 'Thread' as const, id }, query }
}

const liveActivity = (current: ThreadSummary, detail: ThreadDetail) => {
  const { status, lastActivityAt, starting, alert } = detail
  const { starting: _starting, alert: _alert, unseenFailure: _unseen, ...summary } = current
  const unseenFailure = failureSeen(current, detail) ? false : detail.unseenFailure

  return {
    ...summary,
    status,
    lastActivityAt,
    ...(starting && { starting }),
    ...(alert !== undefined && { alert }),
    ...(unseenFailure !== undefined && { unseenFailure }),
  }
}

export const liveWorkspace = (
  workspace: Workspace,
  thread: AsyncResult.AsyncResult<ThreadDetail, WorkspaceError>,
  selected: ThreadId | null,
): Workspace => {
  if (!AsyncResult.isSuccess(thread) || thread.value.id !== selected) {
    return workspace
  }

  const { id } = thread.value
  const current = workspace.threads.find((entry) => entry.id === id)

  if (current === undefined || newerActivity(current, thread.value)) {
    return workspace
  }

  const updated = liveActivity(current, thread.value)

  if (Equal.equals(current, updated)) {
    return workspace
  }

  return {
    ...workspace,
    threads: workspace.threads.map((entry) => (entry.id === id ? updated : entry)),
  }
}

export const liveSidebar = (
  workspace: Workspace,
  thread: AsyncResult.AsyncResult<ThreadDetail, WorkspaceError>,
  selected: ThreadId | null,
  changes: AppModel['threadChanges'],
) => changedWorkspace(liveWorkspace(workspace, thread, selected), changes)
