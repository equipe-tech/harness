import type { ThreadId } from '@harness/contracts/ids'
import { quotaAppliesToModel } from '@harness/contracts/provider-quota'
import { LifecycleRequest, ThreadLifecycle } from '@harness/contracts/thread-lifecycle'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { Effect, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Subscription } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import { advancedTriage, nextTriaged, triagedThread } from './app-inbox.ts'
import { listedThread, liveSidebar, selectedId } from './app-queries.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { pickedThread, shownSidebarOrder } from './app-thread-navigation.ts'
import { archiveNoticeDuration } from './workspace/components/ThreadArchive.ts'
import {
  currentLifecycleReview,
  currentReceipt,
  lifecycleChange,
  lifecycleHold,
  lifecycleLocked,
  lifecycleTargets,
  lifecycleUndo,
  submittedTargets,
} from './workspace/lifecycle-actions.ts'
import type { LifecycleBatch } from './workspace/lifecycle-actions.ts'
import {
  lifecycleNotice,
  visibleLifecycleBatch,
  withRefused,
  withSucceeded,
} from './workspace/lifecycle-outcome.ts'
import { workspaceCall } from './workspace/services/WorkspaceClient.ts'
import { adjacentThread } from './workspace/sidebar-order.ts'
import { shownRail } from './workspace/sidebar-rail.ts'
import { activeCoordinator } from './workspace/thread-summary.ts'
import { currentWorkspace } from './workspace/workspace-connection.ts'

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
  static readonly layer = this.toLayer(workspaceCall((client) => client.ChangeThreadLifecycle))
}

type Item = LifecycleBatch['items'][number]

const freshDetail = ({ workspace, thread }: AppUpdate['queries']) => {
  if (AsyncResult.isSuccess(thread)) {
    const row = listedThread(workspace, thread.value.id)

    if ((row?.lifecycleSequence ?? 0) > thread.value.sequence) {
      return AsyncResult.initial()
    }
  }

  return thread
}

const visibleWorkspace = ($: AppUpdate) => {
  const workspace = currentWorkspace($.queries.workspace)

  if (workspace === undefined || $.model.settings !== null) {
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

const quotaReset = ($: AppUpdate, id: ThreadId | undefined) => {
  const { thread } = $.queries

  if (!AsyncResult.isSuccess(thread) || thread.waiting || thread.value.id !== id) {
    return null
  }

  const reset = quotaTime(thread.value)

  return reset !== null && reset <= 8.64e15 && reset > ($.model.sidebarNow ?? 0) ? reset : null
}

const navigable = ({ queries, model, props }: AppUpdate, workspace: Workspace) =>
  shownSidebarOrder(
    workspace,
    model,
    selectedId(queries.workspace, model, props.selected) ?? null,
  ).filter((row) => activeCoordinator(row) && !row.starting && !model.archives[row.id]?.sending)

const advanceAfter = (
  $: AppUpdate,
  workspace: Workspace,
  id: ThreadId,
): LifecycleBatch['advance'] => {
  const navigation = $.model.manualNavigation

  if (triagedThread($) === id) {
    return { next: nextTriaged($, id), navigation }
  }

  const order = navigable($, workspace)
  const next = adjacentThread(order, id, 'Next') ?? adjacentThread(order, id, 'Previous')

  return next ? { next, navigation } : null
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
const startedLifecycle = { ...closedMenus, groupError: null }

const send = (
  $: AppUpdate,
  batch: LifecycleBatch,
  writes: ReadonlyArray<LifecycleRequest>,
  refusals: LifecycleBatch | null = null,
) =>
  $.evolve({
    ...startedLifecycle,
    selected: selectedId($.queries.workspace, $.model, $.props.selected) ?? $.model.selected,
    lifecycleRequest: batch.request,
    ...(refusals && { lifecycleRefusals: [...$.model.lifecycleRefusals, refusals] }),
    lifecycleBatch: {
      ...batch,
      offset: 0,
      archiveSequence: $.model.archiveSequence,
      phase: writes.length ? 'Pending' : 'Results',
    },
    ...(!batch.undo && { selection: null }),
    ...(batch.triage && { panelOpen: false }),
  }).run(...writes.map((payload) => write(batch.request, payload)))

const submit = ($: AppUpdate, batch: LifecycleBatch) => {
  const change = lifecycleChange(batch, $.model.sidebarNow)

  if (!change) {
    return $.model
  }

  const writes = batch.items.flatMap(({ id, sequence, before, blocked }) =>
    blocked ? [] : [{ id, sequence, revision: before?.revision ?? null, change }],
  )

  return send($, batch, writes)
}

const actsOnTriaged = ($: AppUpdate, ids: ReadonlyArray<ThreadId>) =>
  ids.length === 1 && triagedThread($) === ids[0]

const requested = AppDef.update('RequestedLifecycle', ($, { action, ids }) => {
  const workspace = visibleWorkspace($)
  const [first] = ids

  if (!workspace || !first || lifecycleHold($.queries.workspace, $.model, ids) !== null) {
    return $.evolve(closedMenus)
  }

  const targets = lifecycleTargets(workspace, $.model, action, ids)

  if (!targets) {
    return $.evolve(closedMenus)
  }

  const request = $.model.lifecycleRequest + 1
  const selection = ids.length > 1 ? $.model.selection : null

  const batch: LifecycleBatch = {
    request,
    action,
    items: submittedTargets(action, targets),
    selection,
    phase: 'Review',
    offset: 0,
    undo: false,
    archiveSequence: $.model.archiveSequence,
    triage: actsOnTriaged($, ids),
    advance: action === 'CompleteNext' ? advanceAfter($, workspace, first) : null,
    snooze: {
      preset: 'Hour',
      wakeOnResult: true,
      custom: '',
      quota: selection ? null : quotaReset($, first),
    },
  }

  return action === 'Snooze'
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

  if (batch?.request !== request || batch.phase !== 'Review' || lifecycleLocked($.model)) {
    return $.model
  }

  const workspace = visibleWorkspace($)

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
  $: AppUpdate,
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
  const workspace = visibleWorkspace($)

  if (
    !workspace ||
    batch?.request !== request ||
    batch.phase !== 'Results' ||
    batch.undo ||
    lifecycleLocked($.model)
  ) {
    return $.model
  }

  const { items, writes } = lifecycleUndo(workspace, $.model, batch)

  return items.length === 0
    ? $.model
    : send(
        $,
        { ...batch, request: request + 1, undo: true, items, advance: null },
        writes.toReversed(),
        withRefused(batch),
      )
})

const validSource = (workspace: Workspace, model: AppModel, item: Item) =>
  currentReceipt(
    model,
    workspace.threads.find((row) => row.id === item.id),
    item,
  )

const completedSource = ($: AppUpdate, navigation: number, item: Item) => {
  if (navigation !== $.model.manualNavigation || item.receipt?.state !== 'Completed') {
    return
  }

  const workspace = visibleWorkspace($)

  return workspace && validSource(workspace, $.model, item) ? workspace : undefined
}

const advanced = ($: AppUpdate, { advance, triage }: LifecycleBatch, item: Item) => {
  const workspace = advance && completedSource($, advance.navigation, item)

  if (!workspace) {
    return
  }

  if (triage) {
    return triagedThread($) === item.id
      ? ($: AppUpdate) => advancedTriage($, item.id, advance.next)
      : undefined
  }

  const next = navigable($, workspace).find((row) => row.id === advance.next)?.id

  return next && (($: AppUpdate) => pickedThread($, AppMessage.PickedThread({ id: next })))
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
    const update = ($: AppUpdate) => $.evolve({ lifecycleBatch: { ...batch, phase, items } })

    return advance ? $.combine(update, advance) : update($)
  },
)

export const lifecycleNoticeSubscription = (model: AppModel) => {
  const batch = lifecycleNotice(model)

  return (
    batch?.phase === 'Results' &&
    Subscription.make(
      `lifecycle-notice-${batch.request}`,
      Stream.fromEffect(
        Effect.as(
          Effect.sleep(archiveNoticeDuration),
          AppMessage.ElapsedLifecycleNotice({ request: batch.request }),
        ),
      ),
    )
  )
}

export const lifecycleUpdates = {
  RequestedLifecycle: requested,
  ConfirmedLifecycle: confirmed,
  RequestedLifecycleUndo: undo,
  SettledLifecycle: settled,
  PagedLifecycle: AppDef.update('PagedLifecycle', ($, { request, offset }) => {
    const { lifecycleBatch: batch, lifecycleRefusals } = $.model
    const report = lifecycleRefusals.find((entry) => entry.request === request)

    if (report && offset < report.items.length) {
      return $.evolve({
        lifecycleRefusals: lifecycleRefusals.map((entry) =>
          entry === report ? { ...entry, offset } : entry,
        ),
      })
    }

    return batch?.request === request && offset < batch.items.length
      ? $.evolve({ lifecycleBatch: { ...batch, offset } })
      : $.model
  }),
  DismissedLifecycle: AppDef.update('DismissedLifecycle', ($, { request }) => {
    const { lifecycleBatch: batch, lifecycleRefusals } = $.model

    if (lifecycleRefusals.some((refusal) => refusal.request === request)) {
      return $.evolve({
        lifecycleRefusals: lifecycleRefusals.filter((entry) => entry.request !== request),
      })
    }

    if (batch?.request !== request || batch.phase === 'Pending') {
      return $.model
    }

    return $.evolve({
      lifecycleBatch: batch.phase === 'Results' && !batch.triage ? withSucceeded(batch) : null,
    })
  }),
  ElapsedLifecycleNotice: AppDef.update('ElapsedLifecycleNotice', ($, { request }) => {
    const batch = $.model.lifecycleBatch

    return batch?.request === request && batch.phase === 'Results'
      ? $.evolve({ lifecycleBatch: withRefused(batch) })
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
