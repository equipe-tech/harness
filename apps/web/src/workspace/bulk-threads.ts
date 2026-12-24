import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import type { AppModel } from '../app-state.ts'
import type { WatchedWorkspace } from './services/WorkspaceClient.ts'
import { attentionQueue, filteredInbox, sidebarLists } from './sidebar-order.ts'
import { selectableThread, SidebarSelection } from './sidebar-selection.ts'
import { threadReadRequest } from './thread-read.ts'
import { archiveState, canMarkUnread } from './thread-summary.ts'

export const BulkAction = Schema.Literals(['Pin', 'Unpin', 'MarkRead', 'MarkUnread', 'Archive'])

export type BulkAction = typeof BulkAction.Type

const BulkPlan = Schema.Struct({
  action: BulkAction,
  selection: Schema.NullOr(SidebarSelection),
  items: Schema.Array(
    Schema.Struct({
      id: ThreadId,
      title: Schema.String,
      blocked: Schema.NullOr(Schema.String),
      readSequence: Schema.NullOr(Schema.Natural),
    }),
  ),
})

export type BulkPlan = typeof BulkPlan.Type

const BulkResult = Schema.Struct({
  id: ThreadId,
  request: Schema.Natural,
  pending: Schema.Boolean,
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

export const BulkThreads = Schema.Struct({
  plan: BulkPlan,
  phase: Schema.Literals(['Review', 'Changed', 'Results']),
  results: Schema.Array(BulkResult),
  page: Schema.optionalKey(Schema.Natural),
})

export type BulkThreads = typeof BulkThreads.Type

export const bulkThreadMessages = {
  RequestedBulkThreads: { plan: BulkPlan },
  ConfirmedBulkArchive: { request: Schema.Natural },
  DismissedBulkThreads: { request: Schema.Natural },
  PagedBulkThreads: { request: Schema.Natural, page: Schema.Natural },
  SettledBulkRead: {
    id: ThreadId,
    request: Schema.Natural,
    error: Schema.NullOr(WorkspaceError.fields.reason),
  },
}

export const bulkPending = (batch: BulkThreads | null) =>
  batch?.results.some((result) => result.pending) === true

const blockedReason: Record<BulkAction, (row: ThreadSummary) => string | null> = {
  Pin: (row) => (row.pinnedAt === undefined ? null : 'Already pinned'),
  Unpin: (row) => (row.pinnedAt === undefined ? 'Not pinned' : null),
  MarkRead: (row) => (threadReadRequest(row) ? null : 'No unread result'),
  MarkUnread: (row) => (canMarkUnread(row) ? null : 'No read result'),
  Archive: (row) => (archiveState(row, undefined).archiveDisabled ? 'Run still open' : null),
}

const matches = (row: ThreadSummary, project: string, group: string | null) =>
  selectableThread(row) && row.project === project && (row.group?.id ?? null) === group

const changeInProgress = ({ archives, threadChanges }: AppModel, scope: 'All' | 'Read') => {
  const busy = new Set(
    threadChanges
      .filter(({ sending, edit }) => sending && (scope === 'All' || edit._tag === 'MarkUnread'))
      .map(({ id }) => id),
  )

  return (id: ThreadId) => archives[id]?.sending || busy.has(id)
}

export const bulkTargets = (
  workspace: typeof WatchedWorkspace.Type,
  model: AppModel,
  selection: SidebarSelection,
) => {
  if (workspace.preview || workspace.reconnecting || selection.expectedMemberships.length === 0) {
    return null
  }

  const rows = new Map(workspace.threads.map((row) => [row.id, row]))
  const targets = new Map<ThreadId, ThreadSummary>()

  for (const { thread, group } of selection.expectedMemberships) {
    const row = rows.get(thread)

    if (
      !row ||
      targets.has(thread) ||
      !matches(row, selection.project, group) ||
      model.archives[thread]?.target === 'Archived'
    ) {
      return null
    }

    targets.set(thread, row)
  }

  const busy = changeInProgress(model, 'All')

  return (action: BulkAction): BulkPlan => ({
    selection,
    action,
    items: Array.from(targets.values(), (row) => ({
      id: row.id,
      title: row.title,
      blocked: busy(row.id) ? 'Change in progress' : blockedReason[action](row),
      readSequence: action === 'MarkRead' ? (threadReadRequest(row)?.sequence ?? null) : null,
    })),
  })
}

export const inboxReadPlan = (
  workspace: typeof WatchedWorkspace.Type,
  model: AppModel,
): BulkPlan | undefined => {
  if (
    model.view !== 'Inbox' ||
    model.search !== null ||
    model.selection ||
    workspace.preview ||
    workspace.reconnecting
  ) {
    return undefined
  }

  const { live } = sidebarLists(workspace, model.archives)
  const shown = filteredInbox(attentionQueue(live), model.inboxFilter)
  const busy = changeInProgress(model, 'Read')

  const items = shown.flatMap((row) => {
    const receipt = threadReadRequest(row)

    return receipt && !busy(row.id)
      ? [{ id: row.id, title: row.title, readSequence: receipt.sequence, blocked: null }]
      : []
  })

  return items.length > 0 ? { action: 'MarkRead', selection: null, items } : undefined
}
