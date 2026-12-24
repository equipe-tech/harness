import type { Workspace } from '@harness/contracts/workspace-rpc'
import { Equal } from 'effect'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'

import { AppMessage } from '../../app-state.ts'
import type { AppModel } from '../../app-state.ts'
import { BulkAction, bulkTargets } from '../bulk-threads.ts'
import type { BulkPlan, BulkThreads } from '../bulk-threads.ts'
import { counted } from '../count-label.ts'
import { lifecycleChoices } from '../lifecycle-choices.ts'
import type { SidebarSelection } from '../sidebar-selection.ts'
import { threadChangeFailureText } from './ThreadArchive.ts'

type H = Html.H<typeof AppMessage.Type>

const labels: Record<BulkAction, string> = {
  Pin: 'Pin',
  Unpin: 'Unpin',
  MarkRead: 'Mark read',
  MarkUnread: 'Mark unread',
  Archive: 'Archive',
}

const eligibleCount = (plan: BulkPlan) =>
  plan.items.filter(({ blocked }) => blocked === null).length

export const bulkButton = (
  h: H,
  label: string,
  message: typeof AppMessage.Type,
  disabled = false,
) =>
  h.button
    .class(buttonClass({ variant: 'secondary', size: 'xs' }))
    .attr('type', 'button')
    .disabled(disabled)
    .on('click', message)
    .children(label)

const actionButton = (h: H, plan: BulkPlan) => {
  const eligible = eligibleCount(plan)
  const suffix = plan.action === 'Archive' ? '…' : ''
  const label = `${labels[plan.action]} (${eligible})${suffix}`

  return bulkButton(h, label, AppMessage.RequestedBulkThreads({ plan }), eligible === 0)
}

const dismiss = (h: H, request: number, label: string) =>
  bulkButton(h, label, AppMessage.DismissedBulkThreads({ request }))

const resultLabel = (result: BulkThreads['results'][number] | undefined) => {
  if (!result) {
    return 'Eligible'
  }

  if (result.pending) {
    return 'Pending'
  }

  if (result.error === 'ServerOutdated') {
    return threadChangeFailureText(result.error, 'archive')
  }

  return result.error === null ? 'Succeeded' : `Failed: ${result.error}`
}

const pageSize = 50

const pager = (h: H, page: number, total: number, request: number) => {
  const first = page * pageSize
  const turn = (to: number) => AppMessage.PagedBulkThreads({ request, page: to })

  return h.div
    .class('bulk-thread-buttons')
    .children(
      bulkButton(h, 'Previous', turn(Math.max(0, page - 1)), page === 0),
      h.span.children(`${first + 1}-${Math.min(first + pageSize, total)} of ${total}`),
      bulkButton(h, 'Next', turn(page + 1), first + pageSize >= total),
    )
}

const itemList = (h: H, batch: BulkThreads, request: number) => {
  const { items } = batch.plan
  const page = batch.page ?? 0
  const results = new Map(batch.results.map((result) => [result.id, result]))

  const list = h.ul
    .key(`page-${page}`)
    .class('bulk-thread-items')
    .children(
      items
        .slice(page * pageSize, (page + 1) * pageSize)
        .map(({ id, title, blocked }) =>
          h.li
            .key(id)
            .children(
              h.span.class('truncate').attr('title', title).children(title),
              h.span.children(
                blocked === null ? resultLabel(results.get(id)) : `Skipped: ${blocked}`,
              ),
            ),
        ),
    )

  return [list, items.length > pageSize && pager(h, page, items.length, request).key('pager')]
}

const results = (h: H, batch: BulkThreads, request: number) => {
  const pending = batch.results.filter((result) => result.pending).length
  const failed = batch.results.filter((result) => result.error !== null).length
  const success = batch.results.length - failed - pending
  const skipped = batch.plan.items.length - batch.results.length

  return h.div
    .class('bulk-thread-report')
    .children(
      h.p
        .attr('role', 'status')
        .children(
          `${labels[batch.plan.action]}: ${success} succeeded, ${failed} failed, ${skipped} skipped`,
          pending > 0 && `, ${pending} pending`,
        ),
      itemList(h, batch, request),
      pending === 0 && dismiss(h, request, 'Dismiss results'),
    )
}

const review = (h: H, batch: BulkThreads, request: number, current: BulkPlan | undefined) => {
  if (!Equal.equals(batch.plan, current)) {
    return h.div
      .class('bulk-thread-report')
      .children(
        h.p
          .attr('role', 'alert')
          .children('Threads changed. Nothing was submitted. Review the selection again.'),
        dismiss(h, request, 'Close review'),
      )
  }

  const count = eligibleCount(batch.plan)
  const blocked = batch.plan.items.length - count

  return h.div
    .class('bulk-thread-report')
    .children(
      h.p.children(
        `Archive ${counted(count, batch.plan.completedOnly ? 'completed thread' : 'thread')}? ${blocked} blocked. Blocked threads stay unarchived.`,
      ),
      itemList(h, batch, request),
      h.div
        .class('bulk-thread-buttons')
        .children(
          dismiss(h, request, 'Cancel'),
          bulkButton(
            h,
            `Confirm archive (${count})`,
            AppMessage.ConfirmedBulkArchive({ request }),
            count === 0,
          ),
        ),
    )
}

const lifecycleButtons = (h: H, workspace: Workspace, selection: SidebarSelection) => {
  const ids = selection.expectedMemberships.map(({ thread }) => thread)
  const selected = new Set(ids)
  const rows = workspace.threads.filter((row) => selected.has(row.id))

  return lifecycleChoices(rows, false).map(({ value: action, label }) =>
    bulkButton(h, label, AppMessage.RequestedLifecycle({ action, ids })),
  )
}

const controls = (
  h: H,
  plan: ReturnType<typeof bulkTargets>,
  workspace: Workspace,
  selection: SidebarSelection,
) =>
  plan
    ? h.div.class('bulk-thread-buttons').children(
        lifecycleButtons(h, workspace, selection),
        BulkAction.literals.map((action) => actionButton(h, plan(action))),
      )
    : h.p
        .attr('role', 'alert')
        .children('Selection unavailable. Check the connection and select the threads again.')

export const bulkThreadActions = (h: H, model: AppModel, workspace: Workspace) => {
  const { bulkThreads, bulkThreadSequence } = model
  const selection = model.selection

  const plan = selection
    ? bulkTargets(workspace, model, selection, bulkThreads?.plan.completedOnly)
    : null

  if (bulkThreads !== null && bulkThreads.phase !== 'Results') {
    return review(
      h,
      bulkThreads,
      bulkThreadSequence,
      bulkThreads.phase === 'Review' ? plan?.('Archive') : undefined,
    )
  }

  return h.div
    .class('bulk-thread-actions')
    .children(
      selection && !bulkThreads && controls(h, plan, workspace, selection),
      bulkThreads && results(h, bulkThreads, bulkThreadSequence),
    )
}
