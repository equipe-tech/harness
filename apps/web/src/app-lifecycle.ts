import type { ThreadId } from '@harness/contracts/ids'
import { quotaAppliesToModel } from '@harness/contracts/provider-quota'
import { LifecycleRequest, ThreadLifecycle } from '@harness/contracts/thread-lifecycle'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { advancedTriage, nextTriaged, triagedThread } from './app-inbox.ts'
import { listedThread, liveSidebar, selectedId } from './app-queries.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { pickedThread } from './app-thread-navigation.ts'
import { bulkPending } from './workspace/bulk-threads.ts'
import {
  currentLifecycleReview,
  currentReceipt,
  lifecycleChange,
  lifecycleTargets,
  lifecycleUndo,
  visibleLifecycleBatch,
} from './workspace/lifecycle-actions.ts'
import type { LifecycleBatch } from './workspace/lifecycle-actions.ts'
import { WorkspaceClient, workspaceFailure } from './workspace/services/WorkspaceClient.ts'
import { adjacentThread, sidebarOrder } from './workspace/sidebar-order.ts'
import { shownRail } from './workspace/sidebar-rail.ts'
import { activeCoordinator } from './workspace/thread-summary.ts'

export class ChangeThreadLifecycle extends Command.Service<ChangeThreadLifecycle>()(
  'workspace/ChangeThreadLifecycle',
  {
    args: LifecycleRequest.fields,
    success: ThreadLifecycle,
    error: WorkspaceError,
    mode: 'queue',
    group: ['id'],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) =>
        client.ChangeThreadLifecycle(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

type Update = Parameters<typeof pickedThread>[0]

type Item = LifecycleBatch['items'][number]

const freshDetail = ({ workspace, thread }: Update['queries']) => {
  if (AsyncResult.isSuccess(thread)) {
    const row = listedThread(workspace, thread.value.id)

    if ((row?.lifecycleSequence ?? 0) > thread.value.sequence) {
      return AsyncResult.initial()
    }
  }

  return thread
}

const currentWorkspace = ($: Update) => {
  const { workspace } = $.queries

  if (
    !AsyncResult.isSuccess(workspace) ||
    workspace.waiting ||
    workspace.value.preview ||
    workspace.value.reconnecting ||
    $.model.settings !== null
  ) {
    return
  }

  const selected = selectedId(workspace, $.model, $.props.selected) ?? null

  return liveSidebar(workspace.value, freshDetail($.queries), selected, $.model.threadChanges)
}

const quotaTime = ({ quotaResume, meters, model }: ThreadDetail) => {
  const quota = meters?.quota

  return (
    quotaResume?.schedule?.resetsAt ??
    (quota && quotaAppliesToModel(quota.window, model) ? quota.resetsAt : null)
  )
}

const quotaReset = ($: Update, id: ThreadId | undefined) => {
  const { thread } = $.queries

  if (!AsyncResult.isSuccess(thread) || thread.waiting || thread.value.id !== id) {
    return null
  }

  const reset = quotaTime(thread.value)

  return reset !== null && reset <= 8.64e15 && reset > ($.model.sidebarNow ?? 0) ? reset : null
}

const navigable = (workspace: Workspace, model: AppModel) =>
  sidebarOrder(workspace, model).filter(
    (row) => activeCoordinator(row) && !row.starting && !model.archives[row.id]?.sending,
  )

const advanceAfter = ($: Update, workspace: Workspace, id: ThreadId): LifecycleBatch['advance'] => {
  const navigation = $.model.manualNavigation

  if (triagedThread($) === id) {
    return { triage: true, next: nextTriaged($, id), navigation }
  }

  const order = navigable(workspace, { ...$.model, selected: id })
  const next = adjacentThread(order, id, 'Next') ?? adjacentThread(order, id, 'Previous')

  return next ? { triage: false, next, navigation } : null
}

const write = (request: number, payload: LifecycleRequest) => {
  const { id, revision } = payload
  const key = { request, id, revision }

  return ChangeThreadLifecycle.make(payload).pipe(
    Command.match({
      onSuccess: (receipt) => AppMessage.SettledLifecycle({ ...key, receipt, error: null }),
      onFailure: ({ reason }) =>
        AppMessage.SettledLifecycle({ ...key, receipt: null, error: reason }),
    }),
  )
}

const closedMenus = { threadMenu: null, groupMenu: null }
const startedLifecycle = { ...closedMenus, bulkThreads: null, groupError: null }

const send = ($: Update, batch: LifecycleBatch, writes: ReadonlyArray<LifecycleRequest>) =>
  $.evolve({
    ...startedLifecycle,
    selected: selectedId($.queries.workspace, $.model, $.props.selected) ?? $.model.selected,
    lifecycleRequest: batch.request,
    lifecycleBatch: { ...batch, offset: 0, phase: writes.length ? 'Pending' : 'Results' },
    ...(!batch.undo && { selection: null }),
  }).run(...writes.map((payload) => write(batch.request, payload)))

const submit = ($: Update, batch: LifecycleBatch) => {
  const change = lifecycleChange(batch, $.model.sidebarNow)

  if (!change) {
    return $.model
  }

  const writes = batch.items.flatMap(({ id, sequence, before, blocked }) =>
    blocked ? [] : [{ id, sequence, revision: before?.revision ?? null, change }],
  )

  return send($, batch, writes)
}

const locked = (model: AppModel) =>
  model.lifecycleBatch?.phase === 'Pending' ||
  model.groupPending ||
  model.groupEditor !== null ||
  bulkPending(model.bulkThreads) ||
  model.bulkThreads?.phase === 'Review'

const requested = AppDef.update('RequestedLifecycle', ($, { action, ids }) => {
  const workspace = currentWorkspace($)
  const [first] = ids

  if (!workspace || !first || locked($.model)) {
    return $.evolve(closedMenus)
  }

  const items = lifecycleTargets(workspace, $.model, action, ids)

  if (!items) {
    return $.evolve(closedMenus)
  }

  const request = $.model.lifecycleRequest + 1
  const selection = ids.length > 1 ? $.model.selection : null

  const batch: LifecycleBatch = {
    request,
    action,
    items,
    selection,
    phase: 'Review',
    offset: 0,
    undo: false,
    advance: action === 'CompleteNext' ? advanceAfter($, workspace, first) : null,
    snooze: {
      preset: 'Hour',
      wakeOnResult: true,
      custom: '',
      quota: selection ? null : quotaReset($, first),
    },
  }

  return selection || action === 'Snooze'
    ? $.evolve({
        ...startedLifecycle,
        selection,
        lifecycleRequest: request,
        lifecycleBatch: batch,
        panelOpen: true,
        rail: shownRail,
      })
    : submit($, batch)
})

const confirmed = AppDef.update('ConfirmedLifecycle', ($, { request }) => {
  const batch = $.model.lifecycleBatch

  if (batch?.request !== request || batch.phase !== 'Review' || locked($.model)) {
    return $.model
  }

  const workspace = currentWorkspace($)

  if (
    !workspace ||
    !currentLifecycleReview(workspace, $.model, batch) ||
    (batch.snooze.preset === 'Quota' && batch.snooze.quota !== quotaReset($, batch.items[0]?.id))
  ) {
    return $.evolve({ lifecycleBatch: { ...batch, phase: 'Changed' } })
  }

  return submit($, batch)
})

const editSnooze = (
  $: Update,
  request: number,
  edit: (value: LifecycleBatch['snooze']) => LifecycleBatch['snooze'],
) => {
  const batch = $.model.lifecycleBatch

  return batch?.request === request && batch.phase === 'Review' && batch.action === 'Snooze'
    ? $.evolve({ lifecycleBatch: { ...batch, snooze: edit(batch.snooze) } })
    : $.model
}

const undo = AppDef.update('RequestedLifecycleUndo', ($, { request }) => {
  const batch = visibleLifecycleBatch($.model)
  const workspace = currentWorkspace($)

  if (
    !workspace ||
    batch?.request !== request ||
    batch.phase !== 'Results' ||
    batch.undo ||
    locked($.model)
  ) {
    return $.model
  }

  const { items, writes } = lifecycleUndo(workspace, $.model, batch)

  return items.length === 0
    ? $.model
    : send($, { ...batch, request: request + 1, undo: true, items, advance: null }, writes)
})

const validSource = (workspace: Workspace, model: AppModel, item: Item) =>
  currentReceipt(
    model,
    workspace.threads.find((row) => row.id === item.id),
    item,
  )

const completedSource = ($: Update, navigation: number, item: Item) => {
  if (navigation !== $.model.manualNavigation || item.receipt?.state !== 'Completed') {
    return
  }

  const workspace = currentWorkspace($)

  return workspace && validSource(workspace, $.model, item) ? workspace : undefined
}

const advanced = ($: Update, { advance }: LifecycleBatch, item: Item) => {
  const workspace = advance && completedSource($, advance.navigation, item)

  if (!workspace) {
    return
  }

  if (advance.triage) {
    return triagedThread($) === item.id
      ? ($: Update) => advancedTriage($, item.id, advance.next)
      : undefined
  }

  const selected = selectedId($.queries.workspace, $.model, $.props.selected) ?? null
  const order = navigable(workspace, { ...$.model, selected })
  const next = order.find((row) => row.id === advance.next)?.id

  return next && (($: Update) => pickedThread($, AppMessage.PickedThread({ id: next })))
}

const pending = (item: Item) => !item.blocked && !item.receipt && !item.error

const matchingItem = (batch: LifecycleBatch, id: ThreadId, revision: string | null) =>
  batch.items.find(
    (item) => item.id === id && pending(item) && (item.before?.revision ?? null) === revision,
  )

const settled = AppDef.update(
  'SettledLifecycle',
  ($, { request, id, revision, receipt, error }) => {
    const batch = $.model.lifecycleBatch

    if (batch?.request !== request || batch.phase !== 'Pending') {
      return $.model
    }

    const item = matchingItem(batch, id, revision)

    if (!item) {
      return $.model
    }

    const result = { ...item, receipt, error }

    const items = batch.items.map((entry) => (entry === item ? result : entry))
    const phase = items.some(pending) ? 'Pending' : 'Results'
    const advance = advanced($, batch, result)
    const update = ($: Update) => $.evolve({ lifecycleBatch: { ...batch, phase, items } })

    return advance ? $.combine(update, advance) : update($)
  },
)

export const lifecycleUpdates = {
  RequestedLifecycle: requested,
  ConfirmedLifecycle: confirmed,
  RequestedLifecycleUndo: undo,
  SettledLifecycle: settled,
  PagedLifecycle: AppDef.update('PagedLifecycle', ($, { request, offset }) => {
    const batch = $.model.lifecycleBatch

    return batch?.request === request && offset < batch.items.length
      ? $.evolve({ lifecycleBatch: { ...batch, offset } })
      : $.model
  }),
  DismissedLifecycle: AppDef.update('DismissedLifecycle', ($, { request }) => {
    const batch = $.model.lifecycleBatch

    return batch?.request === request && batch.phase !== 'Pending'
      ? $.evolve({ lifecycleBatch: null })
      : $.model
  }),
  PickedSnooze: AppDef.update('PickedSnooze', ($, { request, preset }) =>
    editSnooze($, request, (value) => ({ ...value, preset })),
  ),
  EditedSnooze: AppDef.update('EditedSnooze', ($, { request, custom }) =>
    editSnooze($, request, (value) => ({ ...value, preset: 'Custom', custom })),
  ),
  ToggledWakeOnResult: AppDef.update('ToggledWakeOnResult', ($, { request }) =>
    editSnooze($, request, (value) => ({ ...value, wakeOnResult: !value.wakeOnResult })),
  ),
}
