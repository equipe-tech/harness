import { ThreadId } from '@harness/contracts/ids'
import { LifecycleRequest, ThreadLifecycle } from '@harness/contracts/thread-lifecycle'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { DateTime, Equal, Option, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'

import type { AppModel } from '../app-state.ts'
import { bulkPending, bulkTargets } from './bulk-threads.ts'
import type { WatchedWorkspace } from './services/WorkspaceClient.ts'
import { selectableThread, SidebarSelection } from './sidebar-selection.ts'
import { hasOpenRun, isRunning } from './thread-summary.ts'

const LifecycleAction = Schema.Literals([
  'Complete',
  'CompleteNext',
  'Reopen',
  'Snooze',
  'Wake',
  'Never',
  'Inherit',
])

export type LifecycleAction = typeof LifecycleAction.Type

const preset = Schema.Literals([
  'HalfHour',
  'Hour',
  'LaterToday',
  'TomorrowMorning',
  'Day',
  'NextWeek',
  'Week',
  'Quota',
  'Custom',
  'Indefinite',
])

const target = Schema.Struct({
  id: ThreadId,
  title: Schema.String,
  project: Schema.String,
  group: Schema.NullOr(Schema.String),
  sequence: Schema.Natural,
  before: Schema.NullOr(ThreadLifecycle),
  stream: Schema.NullOr(Schema.Struct({ startedAt: Schema.NullOr(Schema.Natural) })),
  blocked: Schema.NullOr(Schema.String),
  receipt: Schema.NullOr(ThreadLifecycle),
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

type Target = typeof target.Type

export const LifecycleBatch = Schema.Struct({
  request: Schema.Natural,
  action: LifecycleAction,
  phase: Schema.Literals(['Review', 'Changed', 'Pending', 'Results']),
  selection: Schema.NullOr(SidebarSelection),
  items: Schema.Array(target),
  offset: Schema.Natural,
  undo: Schema.Boolean,
  triage: Schema.Boolean,
  advance: Schema.NullOr(
    Schema.Struct({
      next: Schema.NullOr(ThreadId),
      navigation: Schema.Natural,
    }),
  ),
  snooze: Schema.Struct({
    preset,
    custom: Schema.String,
    quota: Schema.NullOr(Schema.Natural),
    wakeOnResult: Schema.Boolean,
  }),
})

export type LifecycleBatch = typeof LifecycleBatch.Type

const request = { request: Schema.Natural }

export const lifecycleMessages = {
  RequestedLifecycle: { action: LifecycleAction, ids: Schema.Array(ThreadId) },
  PickedSnooze: { ...request, preset },
  EditedSnooze: { ...request, custom: Schema.String },
  ToggledWakeOnResult: request,
  ConfirmedLifecycle: request,
  PagedLifecycle: { ...request, offset: Schema.Natural },
  DismissedLifecycle: request,
  RequestedLifecycleUndo: request,
  SettledLifecycle: {
    ...request,
    id: ThreadId,
    revision: LifecycleRequest.fields.revision,
    receipt: target.fields.receipt,
    error: target.fields.error,
  },
}

const completionBlock = (thread: ThreadSummary) => {
  const { alert, lifecycle } = thread

  if (lifecycle?.state === 'Completed') {
    return 'Already completed'
  }

  return hasOpenRun(thread) || (alert?.kind === 'Failed' && alert.paused) ? 'Run still open' : null
}

export const lifecycleBlock: Record<LifecycleAction, (row: ThreadSummary) => string | null> = {
  Complete: completionBlock,
  CompleteNext: completionBlock,
  Reopen: ({ lifecycle }) => (lifecycle?.state === 'Completed' ? null : 'Not completed'),
  Wake: ({ lifecycle }) => (lifecycle?.state === 'Snoozed' ? null : 'Not snoozed'),
  Snooze: ({ lifecycle, status }) =>
    lifecycle?.state === 'Completed'
      ? 'Reopen first'
      : status === 'Waiting'
        ? 'Waiting for input'
        : null,
  Never: ({ lifecycle }) => (lifecycle?.never ? 'Already excluded' : null),
  Inherit: ({ lifecycle }) => (lifecycle?.never ? null : 'Already inherited'),
}

const sendingInput = (draft: AppModel['drafts'][string] | undefined) =>
  draft && (draft.sending || draft.awaitingEcho || draft.outbox)

const pendingChange = 'Another change is in progress'

const threadHold = (model: AppModel, id: ThreadId) => {
  const archive = model.archives[id]

  if (sendingInput(model.drafts[id])) {
    return 'A message to this thread is still being sent'
  }

  return archive?.sending ||
    archive?.target ||
    model.stops[id]?.sending ||
    model.threadChanges.some((change) => change.id === id && change.sending)
    ? pendingChange
    : null
}

export const lifecycleLocked = (model: AppModel) =>
  model.lifecycleBatch?.phase === 'Pending' ||
  model.groupPending ||
  model.groupEditor !== null ||
  bulkPending(model.bulkThreads) ||
  model.bulkThreads?.phase === 'Review'

type Live = typeof WatchedWorkspace.Type

export const lifecycleHold = (
  workspace: AsyncResult.AsyncResult<Live, WorkspaceError>,
  model: AppModel,
  ids: ReadonlyArray<ThreadId>,
) => {
  if (!AsyncResult.isSuccess(workspace) || workspace.waiting || workspace.value.reconnecting) {
    return 'Waiting for the connection'
  }

  if (workspace.value.preview) {
    return 'This workspace is read-only'
  }

  return lifecycleLocked(model)
    ? pendingChange
    : (ids.map((id) => threadHold(model, id)).find((reason) => reason !== null) ?? null)
}

const validSelection = (workspace: Live, model: AppModel, ids: ReadonlyArray<ThreadId>) => {
  const { selection } = model
  const unique = new Set(ids)

  return (
    selection &&
    unique.size === ids.length &&
    selection.expectedMemberships.length === ids.length &&
    selection.expectedMemberships.every(({ thread }) => unique.has(thread)) &&
    bulkTargets(workspace, model, selection)
  )
}

const runningStream = (row: ThreadSummary) =>
  isRunning(row) && !row.alert ? { startedAt: row.runStartedAt ?? null } : null

const observe = (row: ThreadSummary, action: LifecycleAction): Target => ({
  id: row.id,
  title: row.title,
  project: row.project,
  group: row.group?.id ?? null,
  sequence: row.lifecycleSequence ?? 0,
  before: row.lifecycle ?? null,
  blocked: lifecycleBlock[action](row),
  stream: action === 'Snooze' || action === 'Wake' ? runningStream(row) : null,
  receipt: null,
  error: null,
})

const writable = (workspace: Live, model: AppModel) =>
  !workspace.preview && !workspace.reconnecting && !model.groupPending

export const lifecycleTargets = (
  workspace: Live,
  model: AppModel,
  action: LifecycleAction,
  ids: ReadonlyArray<ThreadId>,
): ReadonlyArray<Target> | undefined => {
  if (!writable(workspace, model) || ids.length === 0) {
    return
  }

  if (ids.length > 1 && (action === 'CompleteNext' || !validSelection(workspace, model, ids))) {
    return
  }

  const rows = new Map(workspace.threads.map((row) => [row.id, row]))
  const items: Array<Target> = []

  for (const id of ids) {
    const row = rows.get(id)

    if (!row || !selectableThread(row) || threadHold(model, id) !== null) {
      return
    }

    items.push(observe(row, action))
  }

  return items
}

const streamingProgress = (item: Target, sequence: number, stream: Target['stream']) =>
  item.stream !== null &&
  Equal.equals(item.stream, stream) &&
  item.sequence > 0 &&
  sequence > item.sequence &&
  sequence - item.sequence <= 128

const matchesReview = (item: Target, fresh: Target | undefined) => {
  if (!fresh) {
    return false
  }

  if ((item.blocked && fresh.blocked) || streamingProgress(item, fresh.sequence, fresh.stream)) {
    return Equal.equals(item, { ...fresh, sequence: item.sequence })
  }

  return Equal.equals(item, fresh)
}

export const currentLifecycleReview = (workspace: Live, model: AppModel, batch: LifecycleBatch) => {
  if (batch.selection && !Equal.equals(batch.selection, model.selection)) {
    return false
  }

  const ids = batch.items.map(({ id }) => id)
  const fresh = lifecycleTargets(workspace, model, batch.action, ids)

  return (
    fresh !== undefined && batch.items.every((item, index) => matchesReview(item, fresh[index]))
  )
}

export const visibleLifecycleBatch = (model: AppModel) => {
  const { lifecycleBatch, bulkThreads, groupEditor, groupError, groupPending, selection } = model

  if (!lifecycleBatch || lifecycleBatch.phase === 'Review' || lifecycleBatch.phase === 'Pending') {
    return lifecycleBatch
  }

  if (bulkThreads || groupEditor || groupError || groupPending) {
    return null
  }

  if (selection && lifecycleBatch.phase === 'Results') {
    return null
  }

  return lifecycleBatch
}

export const showsLifecycleLine = ({ triage, phase }: LifecycleBatch) =>
  triage && (phase === 'Pending' || phase === 'Results')

const localTime = (value: string) => {
  const time = DateTime.makeZoned(value + 'Z', {
    timeZone: DateTime.zoneMakeLocal(),
    adjustForTimeZone: true,
    disambiguation: 'reject',
  })

  return Option.isSome(time) && DateTime.formatIsoOffset(time.value).slice(0, 16) === value
    ? DateTime.toEpochMillis(time.value)
    : undefined
}

const calendarWake = (preset: 'LaterToday' | 'TomorrowMorning' | 'NextWeek', now: number) => {
  const local = DateTime.makeZonedUnsafe(now, { timeZone: DateTime.zoneMakeLocal() })
  const today = DateTime.startOf(local, 'day')

  if (preset === 'LaterToday') {
    const evening = DateTime.toEpochMillis(DateTime.setParts(today, { hour: 18 }))
    const lastMinute = DateTime.toEpochMillis(DateTime.setParts(today, { hour: 23, minute: 59 }))

    return evening > now ? evening : Math.min(now + 3_600_000, lastMinute)
  }

  const day =
    preset === 'TomorrowMorning'
      ? DateTime.add(today, { days: 1 })
      : DateTime.startOf(DateTime.add(today, { weeks: 1 }), 'week', { weekStartsOn: 1 })

  return DateTime.toEpochMillis(DateTime.setParts(day, { hour: 9 }))
}

const wakeTime = ({ preset, custom, quota }: LifecycleBatch['snooze'], now: number | null) => {
  if (preset === 'Indefinite') {
    return null
  }

  if (now === null) {
    return
  }

  switch (preset) {
    case 'Custom':
      return localTime(custom)
    case 'Quota':
      return quota ?? undefined
    case 'HalfHour':
      return now + 1_800_000
    case 'Hour':
      return now + 3_600_000
    case 'Day':
      return now + 86_400_000
    case 'Week':
      return now + 604_800_000
    default:
      return calendarWake(preset, now)
  }
}

type Change = LifecycleRequest['change']

export const lifecycleChange = (
  { action, snooze }: LifecycleBatch,
  now: number | null,
): Change | undefined => {
  switch (action) {
    case 'Never':
    case 'Inherit':
      return { _tag: 'Automatic', never: action === 'Never' }
    case 'Snooze': {
      const until = wakeTime(snooze, now)

      return until === null || (until !== undefined && now !== null && until > now)
        ? { _tag: 'Snooze', until, wakeOnResult: snooze.wakeOnResult }
        : undefined
    }
    default:
      return { _tag: action === 'CompleteNext' ? 'Complete' : action }
  }
}

const sameOwner = (row: ThreadSummary, item: Target) =>
  row.project === item.project && (row.group?.id ?? null) === item.group

const matchesRevision = (row: ThreadSummary, item: Target) => {
  const revision = row.lifecycle?.revision

  return item.receipt && (revision === item.receipt.revision || revision === item.before?.revision)
}

const matchesSequence = (row: ThreadSummary, item: Target, change: Change | undefined) => {
  const sequence = row.lifecycleSequence ?? 0

  if (change?._tag !== 'Snooze' && change?._tag !== 'Wake') {
    return sequence === item.sequence
  }

  const stream = runningStream(row)

  return sequence === item.sequence
    ? Equal.equals(item.stream, stream)
    : streamingProgress(item, sequence, stream)
}

export const currentReceipt = (
  model: AppModel,
  row: ThreadSummary | undefined,
  item: Target,
  change?: Change,
) =>
  row &&
  selectableThread(row) &&
  threadHold(model, item.id) === null &&
  sameOwner(row, item) &&
  matchesSequence(row, item, change) &&
  matchesRevision(row, item)

const previousSnooze = (before: Target['before']) =>
  before?.state === 'Snoozed'
    ? { until: before.until ?? null, wakeOnResult: before.wakeOnResult === true }
    : undefined

const inverse = (action: LifecycleAction, before: Target['before']): Change => {
  const snooze = previousSnooze(before)

  switch (action) {
    case 'Never':
    case 'Inherit':
      return { _tag: 'Automatic', never: before?.never === true }
    case 'Complete':
    case 'CompleteNext':
      return snooze ? { _tag: 'Reopen', snooze } : { _tag: 'Reopen' }
    case 'Reopen':
      return { _tag: 'Complete' }
    default:
      return snooze ? { _tag: 'Snooze', ...snooze } : { _tag: 'Wake' }
  }
}

const undoBlock = (
  model: AppModel,
  row: ThreadSummary | undefined,
  item: Target,
  change: Change,
) => {
  if (!currentReceipt(model, row, item, change)) {
    return 'Thread changed'
  }

  if (
    change._tag === 'Snooze' &&
    change.until !== null &&
    (model.sidebarNow === null || change.until <= model.sidebarNow)
  ) {
    return 'Snooze expired'
  }

  return null
}

export const lifecycleUndo = (workspace: Live, model: AppModel, batch: LifecycleBatch) => {
  const rows = new Map(workspace.threads.map((row) => [row.id, row]))
  const items: Array<Target> = []
  const writes: Array<LifecycleRequest> = []

  for (const item of batch.items) {
    const { id, receipt, sequence } = item

    if (!receipt) {
      continue
    }

    const row = rows.get(id)
    const change = inverse(batch.action, item.before)
    const reason = undoBlock(model, row, item, change)

    items.push({ ...item, before: receipt, receipt: null, blocked: reason })

    if (!reason) {
      writes.push({ id, sequence, revision: receipt.revision, change })
    }
  }

  return { items, writes }
}
