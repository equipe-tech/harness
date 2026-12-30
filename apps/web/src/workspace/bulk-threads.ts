import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Array as Arr, Schema } from 'effect'

import type { AppModel } from '../app-state.ts'
import type { ArchiveNotice } from './components/ThreadArchive.ts'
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

const BulkRefusal = Schema.Literals([
  'Already pinned',
  'Not pinned',
  'No unread result',
  'No read result',
  'Run still open',
  'Change in progress',
])

const BulkPlan = Schema.Struct({
  action: BulkAction,
  completedOnly: Schema.optionalKey(Schema.Literal(true)),
  selection: Schema.NullOr(SidebarSelection),
  items: Schema.Array(
    Schema.Struct({
      id: ThreadId,
      title: Schema.String,
      blocked: Schema.NullOr(BulkRefusal),
      lifecycleRevision: Schema.optionalKey(Schema.String),
      readSequence: Schema.NullOr(Schema.Natural),
    }),
  ),
})

export type BulkPlan = typeof BulkPlan.Type

export const eligibleCount = (plan: BulkPlan) =>
  plan.items.filter(({ blocked }) => blocked === null).length

const BulkItem = Schema.Struct({
  id: ThreadId,
  title: Schema.String,
  request: Schema.Natural,
  pending: Schema.Boolean,
  refusal: Schema.optionalKey(BulkRefusal),
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

type BulkItem = typeof BulkItem.Type

export const BulkRun = Schema.Struct({
  request: Schema.Natural,
  action: BulkAction,
  items: Schema.Array(BulkItem),
  reopens: Schema.NullOr(ThreadId),
  page: Schema.optionalKey(Schema.Natural),
})

export type BulkRun = typeof BulkRun.Type

export const bulkThreadMessages = {
  RequestedBulkThreads: { plan: BulkPlan },
  DismissedBulkThreads: { request: Schema.Natural },
  PagedBulkThreads: { request: Schema.Natural, page: Schema.Natural },
  PickedBulkReport: { request: Schema.Natural },
  SettledBulkRead: {
    id: ThreadId,
    request: Schema.Natural,
    error: Schema.NullOr(WorkspaceError.fields.reason),
  },
}

const isPending = ({ pending }: BulkItem) => pending

const hasFailed = ({ error, refusal }: BulkItem) => error !== null || refusal !== undefined

export const failedItems = ({ items }: BulkRun) => items.filter(hasFailed)

export const hasBulkFailures = ({ items }: BulkRun) => items.some(hasFailed)

export const bulkFailurePage = ({ bulkRuns, bulkFailureRequest }: AppModel) => {
  const reports = bulkRuns.filter(hasBulkFailures)
  const picked = reports.findIndex(({ request }) => request === bulkFailureRequest)
  const index = picked === -1 ? reports.length - 1 : picked
  const run = reports[index]

  return run === undefined ? null : { reports, index, run }
}

const runPending = ({ items }: BulkRun) => items.some(isPending)

const remaining = (runs: ReadonlyArray<BulkRun>) =>
  runs.filter(({ items }) => items.some((item) => isPending(item) || hasFailed(item)))

export const settledRun = (
  runs: ReadonlyArray<BulkRun>,
  matches: (run: BulkRun, item: BulkItem) => boolean,
  error: BulkItem['error'],
): BulkRun | undefined => {
  for (const run of runs) {
    const settled = run.items.find((item) => item.pending && matches(run, item))

    if (settled) {
      return {
        ...run,
        items: run.items.map((item) =>
          item === settled ? { ...item, pending: false, error } : item,
        ),
      }
    }
  }

  return undefined
}

export const startedRun = (runs: ReadonlyArray<BulkRun>, run: BulkRun) => remaining([...runs, run])

export const runNotice = (
  run: BulkRun,
  latest: number,
  canUndo: (id: ThreadId) => boolean,
): ArchiveNotice | null => {
  if (runPending(run)) {
    return null
  }

  const succeeded = run.items.filter((item) => !isPending(item) && !hasFailed(item))
  const sequence = Math.max(...succeeded.map(({ request }) => request))
  const archived = succeeded.filter(({ id }) => canUndo(id))

  if (sequence < latest || !Arr.isArrayNonEmpty(archived)) {
    return null
  }

  return {
    threads: Arr.map(archived, ({ id, title }) => ({ id, title })),
    reopens: archived.some(({ id }) => id === run.reopens) ? run.reopens : null,
    sequence,
  }
}

export const withRun = (runs: ReadonlyArray<BulkRun>, next: BulkRun) =>
  remaining(runs.map((run) => (run.request === next.request ? next : run)))

export const withoutFailures = (runs: ReadonlyArray<BulkRun>, request: number) =>
  remaining(
    runs.map((run) =>
      run.request === request
        ? { ...run, items: run.items.filter((item) => !hasFailed(item)), page: 0 }
        : run,
    ),
  )

export const archivingCount = (runs: ReadonlyArray<BulkRun>) =>
  runs
    .filter((run) => run.action === 'Archive' && runPending(run))
    .reduce((count, { items }) => count + items.filter((item) => !hasFailed(item)).length, 0)

const markingRead = (runs: ReadonlyArray<BulkRun>) =>
  runs.flatMap(({ action, items }) =>
    action === 'MarkRead' ? items.filter(isPending).map(({ id }) => id) : [],
  )

const blockedReason: Record<BulkAction, (row: ThreadSummary) => typeof BulkRefusal.Type | null> = {
  Pin: (row) => (row.pinnedAt === undefined ? null : 'Already pinned'),
  Unpin: (row) => (row.pinnedAt === undefined ? 'Not pinned' : null),
  MarkRead: (row) => (threadReadRequest(row) ? null : 'No unread result'),
  MarkUnread: (row) => (canMarkUnread(row) ? null : 'No read result'),
  Archive: (row) => (archiveState(row, undefined).archiveDisabled ? 'Run still open' : null),
}

const inView = (row: ThreadSummary, model: AppModel) => {
  const { view, openShelves } = model
  const state = row.lifecycle?.state

  if (state === undefined || state === 'Active') {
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

const changeInProgress = (
  { archives, threadChanges, bulkRuns }: AppModel,
  scope: 'All' | 'Read',
) => {
  const changing = threadChanges
    .filter(({ sending, edit }) => sending && (scope === 'All' || edit._tag === 'MarkUnread'))
    .map(({ id }) => id)

  const busy = new Set(scope === 'All' ? changing : [...changing, ...markingRead(bulkRuns)])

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
