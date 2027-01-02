import type { ThreadId } from '@harness/contracts/ids'
import type {
  ThreadDetail,
  ThreadSummary,
  Workspace,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import { Equal, Order } from 'effect'
import { AsyncResult } from 'effect/reactivity'

import { checkoutArgs, detailArgs, filesArgs } from './app-pull-request-queries.ts'
import { roomQueries } from './app-room-queries.ts'
import type { AppScope, ThreadResult, WorkspaceResult } from './app-sheet.ts'
import { isComposing } from './app-sheet.ts'
import type { AppModel } from './app-state.ts'
import { GetCheckoutFiles } from './queries/GetCheckoutFiles.ts'
import { GetDiffFiles } from './queries/GetDiffFiles.ts'
import { GetInboxPreviews } from './queries/GetInboxPreviews.ts'
import { GetNewChat } from './queries/GetNewChat.ts'
import { GetPullRequestDetail } from './queries/GetPullRequestDetail.ts'
import { GetRecentThread } from './queries/GetRecentThread.ts'
import { GetThread } from './queries/GetThread.ts'
import { ListProjects } from './queries/ListProjects.ts'
import { ListSkills } from './queries/ListSkills.ts'
import { fileSearchDebounce, SearchFiles } from './queries/SearchFiles.ts'
import { pullRequestSearchDebounce, SearchPullRequests } from './queries/SearchPullRequests.ts'
import { WatchWorkspace } from './queries/WatchWorkspace.ts'
import { shownPrompt } from './workspace/deletion-prompts.ts'
import { fileQuery } from './workspace/file-mentions.ts'
import { listsPullRequests, pullRequestLookup } from './workspace/pull-request-mentions.ts'
import type { PullRequestSources } from './workspace/pull-request-mentions.ts'
import { unsentSide } from './workspace/side-start.ts'
import { attentionQueue, sidebarLists } from './workspace/sidebar-order.ts'
import { listsSkills } from './workspace/skill-mentions.ts'
import { changedWorkspace, deletingThread } from './workspace/thread-changes.ts'
import { failureSeen, newerActivity } from './workspace/thread-read.ts'
import { activeCoordinator, isSideChat, isWorker } from './workspace/thread-summary.ts'
import { focusedSideChat, shownSideChat, shownWorker } from './workspace/worker-panel.ts'
import { connectedWorkspace } from './workspace/workspace-connection.ts'

export const listedThread = (workspace: WorkspaceResult, id: string | null) =>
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

export const threadListed = (workspace: WorkspaceResult, id: ThreadId | null) =>
  listedThread(workspace, id) !== undefined

export const defaultThread = (workspace: Workspace, changes: AppModel['threadChanges']) =>
  workspace.threads.find(
    (thread) => activeCoordinator(thread) && !deletingThread(changes, thread.id),
  )?.id

const hostThread = (workspace: WorkspaceResult, id: ThreadId | null) => {
  const thread = listedThread(workspace, id)

  return thread && isSideChat(thread)
    ? listedThread(workspace, thread.coordinator ?? null)?.id
    : thread?.id
}

export const selectedId = (
  workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError>,
  { selected, created, threadChanges }: Pick<AppModel, 'selected' | 'created' | 'threadChanges'>,
  initial: ThreadId | null,
) => {
  if (!AsyncResult.isSuccess(workspace)) {
    return undefined
  }

  const shown =
    selected !== null && selected === created ? selected : hostThread(workspace, selected)

  return (
    [shown, hostThread(workspace, initial)].find(
      (id) => id !== undefined && !deletingThread(threadChanges, id),
    ) ?? defaultThread(workspace.value, threadChanges)
  )
}

export const titledWorkspace = (
  workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError>,
  { threadChanges, selected, deletions }: AppModel,
) => {
  if (threadChanges.length === 0) {
    return workspace
  }

  const prompt = shownPrompt(deletions)

  const titles = threadChanges.filter(
    ({ id, edit }) => edit._tag === 'Rename' && (id === selected || id === prompt?.id),
  )

  return titles.length === 0
    ? workspace
    : AsyncResult.map(workspace, (value) => changedWorkspace(value, titles))
}

export const deletionTitle = (
  workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError>,
  prompt: { readonly id: ThreadId } | null,
) => listedThread(workspace, prompt?.id ?? null)?.title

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
  ...roomQueries,
  projects: {
    query: GetNewChat,
    args: ({ queries }: Selection) => (hasNoThreads(queries.workspace) ? {} : undefined),
  },
  savedProjects: {
    query: ListProjects,
    args: ({ model, queries }: Selection) =>
      model.palette !== null && connectedWorkspace(queries.workspace) ? {} : undefined,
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

      return worker !== undefined && isWorker(worker) && worker.coordinator === coordinator
        ? { id, preview: workspace.value.preview }
        : undefined
    },
  },
  sideChat: {
    query: GetThread,
    dropPrevious: true as const,
    restore: false as const,
    args: ({ model, props, queries: { workspace } }: Selection) => {
      const shown = shownSideChat(model.workerPanel)

      if (
        shown === null ||
        !AsyncResult.isSuccess(workspace) ||
        selectedId(workspace, model, props.selected) !== shown.parent
      ) {
        return undefined
      }

      const row = listedThread(workspace, shown.id)

      const live =
        row === undefined ? model.drafts[shown.id]?.side?.started === true : isSideChat(row)

      return live ? { id: shown.id, preview: workspace.value.preview } : undefined
    },
  },
  pullRequestDetail: {
    query: GetPullRequestDetail,
    restore: false as const,
    args: (scope: Selection) =>
      detailArgs(scope, selectedId(scope.queries.workspace, scope.model, scope.props.selected)),
  },
  checkoutFiles: {
    query: GetCheckoutFiles,
    dropPrevious: true as const,
    restore: false as const,
    args: (scope: Selection) =>
      checkoutArgs(scope, selectedId(scope.queries.workspace, scope.model, scope.props.selected)),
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
    args: (scope: AppScope) => previewArgs(scope),
  },
  files: {
    query: SearchFiles,
    dropPrevious: true as const,
    debounce: fileSearchDebounce,
    args: ({ model, queries }: AppScope) => threadFileSearch(model, queries.thread),
  },
  skills: {
    query: ListSkills,
    dropPrevious: true as const,
    args: ({ model, queries }: AppScope) => threadSkillList(model, queries.thread),
  },
  recentPullRequests: {
    query: SearchPullRequests,
    dropPrevious: true as const,
    args: ({ model, queries }: AppScope) => threadRecentPullRequests(model, queries.thread),
  },
  foundPullRequests: {
    query: SearchPullRequests,
    dropPrevious: true as const,
    debounce: pullRequestSearchDebounce,
    args: ({
      model,
      queries,
    }: AppScope & { readonly queries: Pick<PullRequestSources, 'recentPullRequests'> }) =>
      threadPullRequestLookup(model, queries.thread, queries.recentPullRequests),
  },
}

export const triageQueue = ({ model, props, queries: { workspace, thread } }: AppScope) => {
  if (!AsyncResult.isSuccess(workspace)) {
    return []
  }

  const selected = selectedId(workspace, model, props.selected) ?? null
  const shown = liveSidebar(workspace.value, thread, selected, model.threadChanges)

  return attentionQueue(sidebarLists(shown, model.archives).live, model.keptResult)
}

const previewArgs = (scope: AppScope) => {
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

const typedDraft = (
  { drafts, workerPanel }: Pick<AppModel, 'drafts' | 'workerPanel'>,
  thread: AsyncResult.AsyncResult<ThreadDetail, WorkspaceError>,
) => {
  const chat = focusedSideChat(workerPanel)
  const typed = chat?.id ?? shownThread(thread)
  const draft = typed === null ? undefined : drafts[typed]
  const id = unsentSide(draft?.side ?? null)?.parent ?? typed

  return { id, draft }
}

const threadSkillList = (
  model: Pick<AppModel, 'drafts' | 'preferences' | 'workerPanel'>,
  thread: AsyncResult.AsyncResult<ThreadDetail, WorkspaceError>,
) => {
  const { id, draft } = typedDraft(model, thread)

  return id !== null &&
    draft !== undefined &&
    listsSkills(draft, model.preferences.skillsInSlashMenu)
    ? { scope: { _tag: 'Thread' as const, id } }
    : undefined
}

const threadRecentPullRequests = (
  model: Pick<AppModel, 'drafts' | 'workerPanel'>,
  thread: AsyncResult.AsyncResult<ThreadDetail, WorkspaceError>,
) => {
  const { id, draft } = typedDraft(model, thread)

  return id !== null && draft !== undefined && listsPullRequests(draft)
    ? { scope: { _tag: 'Thread' as const, id }, query: '' }
    : undefined
}

const threadPullRequestLookup = (
  model: Pick<AppModel, 'drafts' | 'workerPanel'>,
  thread: AsyncResult.AsyncResult<ThreadDetail, WorkspaceError>,
  recent: PullRequestSources['recentPullRequests'],
) => {
  const { id, draft } = typedDraft(model, thread)
  const query = draft && pullRequestLookup(draft, recent)

  return id === null || query === undefined
    ? undefined
    : { scope: { _tag: 'Thread' as const, id }, query }
}

const threadFileSearch = (
  model: Pick<AppModel, 'drafts' | 'workerPanel'>,
  thread: AsyncResult.AsyncResult<ThreadDetail, WorkspaceError>,
) => {
  const { id, draft } = typedDraft(model, thread)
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
