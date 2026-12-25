import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import type { AppModel } from '../app-state.ts'
import type { WatchedWorkspace } from './services/WorkspaceClient.ts'
import { attentionQueue, sidebarLists, sidebarSelected } from './sidebar-order.ts'
import { selectableThread, SidebarSelection } from './sidebar-selection.ts'
import { isListView } from './sidebar-views.ts'
import { threadReadRequest } from './thread-read.ts'
import { archiveState, canMarkUnread } from './thread-summary.ts'

export const BulkAction = Schema.Literals(['Pin', 'Unpin', 'MarkRead', 'MarkUnread', 'Archive'])

export type BulkAction = typeof BulkAction.Type

export const bulkLabels: Record<BulkAction, string> = {
  Pin: 'Pin',
  Unpin: 'Unpin',
  MarkRead: 'Mark read',
  MarkUnread: 'Mark unread',
  Archive: 'Archive',
}

const BulkPlan = Schema.Struct({
  action: BulkAction,
  completedOnly: Schema.optionalKey(Schema.Literal(true)),
  selection: Schema.NullOr(SidebarSelection),
  items: Schema.Array(
    Schema.Struct({
      id: ThreadId,
      title: Schema.String,
      blocked: Schema.NullOr(Schema.String),
      lifecycleRevision: Schema.optionalKey(Schema.String),
      readSequence: Schema.NullOr(Schema.Natural),
    }),
  ),
})

export type BulkPlan = typeof BulkPlan.Type

export const eligibleCount = (plan: BulkPlan) =>
  plan.items.filter(({ blocked }) => blocked === null).length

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

const inView = (row: ThreadSummary, model: AppModel) => {
  const { view, search, openShelves } = model
  const state = row.lifecycle?.state

  if (search !== null || state === undefined || state === 'Active') {
    return true
  }

  return (
    isListView(view) && (openShelves.includes(state) || row.id === sidebarSelected(model, false))
  )
}

const matches = (
  row: ThreadSummary,
  project: string,
  group: string | null,
  model: AppModel,
  completedOnly: boolean,
) =>
  selectableThread(row) &&
  row.project === project &&
  (row.group?.id ?? null) === group &&
  model.archives[row.id]?.target !== 'Archived' &&
  (completedOnly ? row.lifecycle?.state === 'Completed' : inView(row, model))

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
  completedOnly = false,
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
      !matches(row, selection.project, group, model, completedOnly)
    ) {
      return null
    }

    targets.set(thread, row)
  }

  const busy = changeInProgress(model, 'All')

  return (action: BulkAction): BulkPlan => ({
    selection,
    action,
    ...(completedOnly && { completedOnly }),
    items: Array.from(targets.values(), (row) => ({
      id: row.id,
      title: row.title,
      ...(action === 'Archive' && row.lifecycle && { lifecycleRevision: row.lifecycle.revision }),
      blocked: busy(row.id) ? 'Change in progress' : blockedReason[action](row),
      readSequence: action === 'MarkRead' ? (threadReadRequest(row)?.sequence ?? null) : null,
    })),
  })
}

export const inboxReadPlan = (
  workspace: typeof WatchedWorkspace.Type,
  model: AppModel,
): BulkPlan | undefined => {
  if (!model.inboxOpen || model.selection || workspace.preview || workspace.reconnecting) {
    return undefined
  }

  const { live } = sidebarLists(workspace, model.archives)
  const shown = attentionQueue(live)
  const busy = changeInProgress(model, 'Read')

  const items = shown.flatMap((row) => {
    const receipt = threadReadRequest(row)

    return receipt && !busy(row.id)
      ? [{ id: row.id, title: row.title, readSequence: receipt.sequence, blocked: null }]
      : []
  })

  return items.length > 0 ? { action: 'MarkRead', selection: null, items } : undefined
}
