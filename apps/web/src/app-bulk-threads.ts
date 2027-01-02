import type { ThreadId } from '@harness/contracts/ids'
import { Equal } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command } from 'effect/ui'

import { requestedArchive } from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import { liveSidebar, selectedId, startingThread } from './app-queries.ts'
import { AppMessage } from './app-state.ts'
import { archiveUndoTarget, threadArchiveUpdates } from './app-thread-archive.ts'
import { threadChangeUpdates } from './app-thread-changes.ts'
import { threadOrganizationUpdates } from './app-thread-organization.ts'
import {
  bulkTargets,
  hasBulkFailures,
  inboxReadPlan,
  runNotice,
  settledRun,
  startedRun,
  withoutFailures,
  withRun,
} from './workspace/bulk-threads.ts'
import type { BulkPlan, BulkRun } from './workspace/bulk-threads.ts'
import type { ArchiveNotice } from './workspace/components/ThreadArchive.ts'
import { MarkThreadRead } from './workspace/thread-organization.ts'

type Item = BulkPlan['items'][number]

const currentPlan = ($: AppUpdate, plan: BulkPlan) => {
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

const read = ($: AppUpdate, id: ThreadId, sequence: number, request: number) =>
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
  ($: AppUpdate) => {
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

const refusedItems = ({ action, items }: BulkPlan) =>
  action === 'Archive'
    ? items.flatMap(({ id, title, blocked }) =>
        blocked === null
          ? []
          : [{ id, title, request: 0, pending: false, error: null, refusal: blocked }],
      )
    : []

const submit = ($: AppUpdate, plan: BulkPlan) => {
  if (!currentPlan($, plan)) {
    return $.evolve({
      groupError: 'SelectionChanged',
      ...(plan.completedOnly && { selection: null }),
    })
  }

  const { archiveSequence, threadChangeSequence, archiveRecovery, bulkRuns } = $.model
  const request = $.model.bulkThreadSequence + 1
  const eligible = plan.items.filter((item) => item.blocked === null)
  const archive = plan.action === 'Archive'
  const first = archive ? archiveSequence : threadChangeSequence

  if (archive) {
    const selected = selectedId($.queries.workspace, $.model, $.props.selected)

    eligible.sort((a, b) => Number(a.id === selected) - Number(b.id === selected))
  }

  const step = $.combine(...eligible.map((item) => applyItem(plan, item, request)))

  const started = eligible.map(({ id, title }, index) => ({
    id,
    title,
    request: plan.action === 'MarkRead' ? request : first + index + 1,
    pending: true,
    error: null,
  }))

  const items = [...started, ...refusedItems(plan)]

  return step.evolve({
    bulkThreadSequence: request,
    bulkRuns: startedRun(bulkRuns, { request, action: plan.action, items, reopens: null }),
    groupError: null,
    ...(archive && { selection: null }),
    ...(archive && !step.model.archiveRecovery?.advanced && { archiveRecovery }),
  })
}

const settledArchive = ($: AppUpdate, run: BulkRun | undefined, notice: ArchiveNotice | null) => {
  if (!run) {
    return $.model
  }

  return $.evolve({
    bulkRuns: (runs) => withRun(runs, run),
    archiveNotice:
      runNotice(run, $.model.lastArchiveSuccess, (id) =>
        archiveUndoTarget($.queries.workspace, $.model.archives, id),
      ) ?? notice,
  })
}

const changesThread = ({ action }: BulkRun) => action !== 'Archive' && action !== 'MarkRead'

export const bulkThreadUpdates = {
  RequestedBulkThreads: AppDef.update('RequestedBulkThreads', ($, { plan }) => submit($, plan)),
  DismissedBulkThreads: AppDef.update('DismissedBulkThreads', ($, { request }) =>
    $.evolve({ bulkRuns: (runs) => withoutFailures(runs, request) }),
  ),
  PagedBulkThreads: AppDef.update('PagedBulkThreads', ($, { request, page }) =>
    $.evolve({
      bulkRuns: (runs) => runs.map((run) => (run.request === request ? { ...run, page } : run)),
    }),
  ),
  PickedBulkReport: AppDef.update('PickedBulkReport', ($, { request }) =>
    $.model.bulkRuns.some((run) => run.request === request && hasBulkFailures(run))
      ? $.evolve({ bulkFailureRequest: request })
      : $.model,
  ),
  SettledBulkRead: AppDef.update('SettledBulkRead', ($, { request, id, error }) => {
    const { bulkRuns } = $.model

    const run = settledRun(
      bulkRuns,
      ({ action }, item) => action === 'MarkRead' && item.request === request && item.id === id,
      error,
    )

    return run ? $.evolve({ bulkRuns: withRun(bulkRuns, run) }) : $.model
  }),
  SettledThreadChange: AppDef.update('SettledThreadChange', ($, { sequence, error }) =>
    $.combine(threadChangeUpdates.SettledThreadChange, ($) => {
      const { bulkRuns } = $.model

      const run = settledRun(
        bulkRuns,
        (candidate, item) => changesThread(candidate) && item.request === sequence,
        error,
      )

      return run ? $.evolve({ bulkRuns: withRun(bulkRuns, run) }) : $.model
    }),
  ),
  ArchivedThread: AppDef.update('ArchivedThread', ($, { id, sequence }) => {
    const { archiveNotice, bulkRuns } = $.model

    const run = settledRun(
      bulkRuns,
      ({ action }, item) => action === 'Archive' && item.request === sequence && item.id === id,
      null,
    )

    return $.combine(threadArchiveUpdates.ArchivedThread, ($) =>
      settledArchive(
        $,
        run && { ...run, reopens: $.model.archiveNotice?.reopens === id ? id : run.reopens },
        archiveNotice,
      ),
    )
  }),
  FailedArchiveChange: AppDef.update('FailedArchiveChange', ($, { id, reason }) =>
    $.combine(threadArchiveUpdates.FailedArchiveChange, ($) => {
      const run = settledRun(
        $.model.bulkRuns,
        ({ action }, item) => action === 'Archive' && item.id === id,
        reason,
      )

      return run === undefined && reason === 'CaptainHasWork'
        ? $.evolve({ captainArchive: id })
        : settledArchive($, run, $.model.archiveNotice)
    }),
  ),
}
