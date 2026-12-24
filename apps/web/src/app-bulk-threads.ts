import type { ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Equal } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command } from 'effect/ui'

import { requestedArchive } from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import { liveSidebar, selectedId, startingThread } from './app-queries.ts'
import { AppMessage } from './app-state.ts'
import { threadArchiveUpdates } from './app-thread-archive.ts'
import { threadChangeUpdates } from './app-thread-changes.ts'
import { threadOrganizationUpdates } from './app-thread-organization.ts'
import { bulkPending, bulkTargets, inboxReadPlan } from './workspace/bulk-threads.ts'
import type { BulkPlan, BulkThreads } from './workspace/bulk-threads.ts'
import { MarkThreadRead } from './workspace/thread-organization.ts'

type Update = Parameters<typeof requestedArchive>[0]

type Item = BulkPlan['items'][number]

const currentPlan = ($: Update, plan: BulkPlan) => {
  const { workspace, thread } = $.queries
  const selection = $.model.selection

  if (!AsyncResult.isSuccess(workspace) || workspace.waiting || workspace.value.reconnecting) {
    return false
  }

  const selected = selectedId(workspace, $.model, $.props.selected) ?? null
  const live = liveSidebar(workspace.value, thread, selected, $.model.threadChanges)

  const fresh = selection
    ? bulkTargets(
        live,
        $.model,
        selection,
        plan.action === 'Archive' && plan.completedOnly,
      )?.(plan.action)
    : inboxReadPlan(live, $.model)

  return Equal.equals(plan, fresh) && !plan.items.some(({ id }) => startingThread($.queries, id))
}

const read = ($: Update, id: ThreadId, sequence: number, request: number) =>
  $.run(
    MarkThreadRead.make({ id, sequence }).pipe(
      Command.match({
        onSuccess: () => AppMessage.SettledBulkRead({ id, request, error: null }),
        onFailure: ({ reason }) => AppMessage.SettledBulkRead({ id, request, error: reason }),
      }),
    ),
  )

const applyItem =
  ({ action, completedOnly }: BulkPlan, item: Item, request: number) =>
  ($: Update) => {
    const { id, readSequence, lifecycleRevision } = item

    switch (action) {
      case 'Archive':
        return requestedArchive(
          $,
          AppMessage.RequestedArchive({
            id,
            ...(completedOnly && lifecycleRevision && { completedRevision: lifecycleRevision }),
          }),
        )
      case 'MarkRead':
        return readSequence === null ? $.model : read($, id, readSequence, request)
      default:
        return threadOrganizationUpdates.PickedThreadAction(
          $,
          AppMessage.PickedThreadAction({ id, action }),
        )
    }
  }

const submit = ($: Update, plan: BulkPlan, confirm: boolean) => {
  const request = $.model.bulkThreadSequence + 1
  const eligible = plan.items.filter((item) => item.blocked === null)

  if (!currentPlan($, plan)) {
    return $.evolve({
      bulkThreadSequence: request,
      bulkThreads: { plan, phase: 'Changed', results: [] },
    })
  }

  if (plan.action === 'Archive' && !confirm) {
    return $.evolve({
      bulkThreadSequence: request,
      bulkThreads: { plan, phase: 'Review', results: [] },
    })
  }

  const { archiveSequence, threadChangeSequence, archiveRecovery } = $.model
  const archive = plan.action === 'Archive'
  const first = archive ? archiveSequence : threadChangeSequence

  if (archive) {
    const selected = selectedId($.queries.workspace, $.model, $.props.selected)

    eligible.sort((a, b) => Number(a.id === selected) - Number(b.id === selected))
  }

  const step = $.combine(...eligible.map((item) => applyItem(plan, item, request)))

  const results = eligible.map(({ id }, index) => ({
    id,
    request: plan.action === 'MarkRead' ? request : first + index + 1,
    pending: true,
    error: null,
  }))

  return step.evolve({
    bulkThreadSequence: request,
    bulkThreads: { plan, phase: 'Results', results },
    ...(archive && { selection: null }),
    ...(archive && !step.model.archiveRecovery?.advanced && { archiveRecovery }),
  })
}

const settle = (
  batch: BulkThreads | null,
  request: number | undefined,
  id: ThreadId | undefined,
  error: WorkspaceError['reason'] | null,
): BulkThreads | null => {
  const pending = batch?.results.find(
    (result) =>
      result.pending &&
      (request === undefined || result.request === request) &&
      (id === undefined || result.id === id),
  )

  return batch && pending
    ? {
        ...batch,
        results: batch.results.map((result) =>
          result === pending ? { ...result, pending: false, error } : result,
        ),
      }
    : batch
}

export const bulkThreadUpdates = {
  RequestedBulkThreads: AppDef.update('RequestedBulkThreads', ($, { plan }) =>
    bulkPending($.model.bulkThreads) ? $.model : submit($, plan, false),
  ),
  ConfirmedBulkArchive: AppDef.update('ConfirmedBulkArchive', ($, { request }) => {
    const { bulkThreads, bulkThreadSequence } = $.model

    return request === bulkThreadSequence && bulkThreads?.phase === 'Review'
      ? submit($, bulkThreads.plan, true)
      : $.model
  }),
  DismissedBulkThreads: AppDef.update('DismissedBulkThreads', ($, { request }) => {
    const { bulkThreadSequence, bulkThreads, selection } = $.model
    const plan = bulkThreads?.plan

    return request === bulkThreadSequence && !bulkPending(bulkThreads)
      ? $.evolve({
          bulkThreads: null,
          ...(plan?.completedOnly &&
            Equal.equals(plan.selection, selection) && { selection: null }),
        })
      : $.model
  }),
  PagedBulkThreads: AppDef.update('PagedBulkThreads', ($, { request, page }) =>
    request === $.model.bulkThreadSequence
      ? $.evolve({ bulkThreads: (batch) => batch && { ...batch, page } })
      : $.model,
  ),
  SettledBulkRead: AppDef.update('SettledBulkRead', ($, { request, id, error }) =>
    $.evolve({
      bulkThreads: (batch) =>
        batch?.plan.action === 'MarkRead' ? settle(batch, request, id, error) : batch,
    }),
  ),
  SettledThreadChange: AppDef.update('SettledThreadChange', ($, { sequence, error }) =>
    $.combine(threadChangeUpdates.SettledThreadChange, ($) =>
      $.evolve({
        bulkThreads: (batch) =>
          batch?.plan.action === 'MarkRead' || batch?.plan.action === 'Archive'
            ? batch
            : settle(batch, sequence, undefined, error),
      }),
    ),
  ),
  ArchivedThread: AppDef.update('ArchivedThread', ($, { id, sequence }) =>
    $.combine(threadArchiveUpdates.ArchivedThread, ($) =>
      $.evolve({
        bulkThreads: (batch) =>
          batch?.plan.action === 'Archive' ? settle(batch, sequence, id, null) : batch,
      }),
    ),
  ),
  FailedArchiveChange: AppDef.update('FailedArchiveChange', ($, { id, reason }) =>
    $.combine(threadArchiveUpdates.FailedArchiveChange, ($) =>
      $.evolve({
        bulkThreads: (batch) =>
          batch?.plan.action === 'Archive' ? settle(batch, undefined, id, reason) : batch,
      }),
    ),
  ),
}
