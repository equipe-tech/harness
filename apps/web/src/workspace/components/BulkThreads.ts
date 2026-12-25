import type { Workspace } from '@harness/contracts/workspace-rpc'
import { Equal } from 'effect'

import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import type { AppModel } from '../../app-state.ts'
import { bulkLabels, bulkTargets, eligibleCount } from '../bulk-threads.ts'
import type { BulkPlan, BulkThreads } from '../bulk-threads.ts'
import { counted } from '../count-label.ts'
import { panelButton, panelPager } from './SidebarPanel.ts'
import { threadChangeFailureText } from './ThreadArchive.ts'

const dismiss = (h: H, request: number, label: string) =>
  panelButton(h, label, AppMessage.DismissedBulkThreads({ request }))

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

  const pager =
    items.length > pageSize &&
    panelPager(h, { first: page * pageSize, size: pageSize, total: items.length }, (first) =>
      AppMessage.PagedBulkThreads({ request, page: first / pageSize }),
    ).key('pager')

  return [list, pager]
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
          `${bulkLabels[batch.plan.action]}: ${success} succeeded, ${failed} failed, ${skipped} skipped`,
          pending > 0 && `, ${pending} pending`,
        ),
      itemList(h, batch, request),
      pending === 0 &&
        h.div.class('panel-actions').children(dismiss(h, request, 'Dismiss results')),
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
        h.div.class('panel-actions').children(dismiss(h, request, 'Close review')),
      )
  }

  const count = eligibleCount(batch.plan)
  const blocked = batch.plan.items.length - count

  return h.div
    .class('bulk-thread-report')
    .children(
      h.strong(
        `Archive ${counted(count, batch.plan.completedOnly ? 'completed thread' : 'thread')}?`,
      ),
      blocked > 0 && h.p.children(`${blocked} blocked. Blocked threads stay unarchived.`),
      itemList(h, batch, request),
      h.div
        .class('panel-actions')
        .children(
          dismiss(h, request, 'Cancel'),
          panelButton(
            h,
            `Confirm archive (${count})`,
            AppMessage.ConfirmedBulkArchive({ request }),
            { variant: 'primary', disabled: count === 0 },
          ),
        ),
    )
}

export const bulkThreadReport = (
  h: H,
  batch: BulkThreads,
  model: AppModel,
  workspace: Workspace,
) => {
  const { bulkThreadSequence: request, selection } = model

  if (batch.phase === 'Results') {
    return results(h, batch, request)
  }

  const plans =
    selection && batch.phase === 'Review'
      ? bulkTargets(workspace, model, selection, batch.plan.completedOnly)
      : null

  return review(h, batch, request, plans?.('Archive'))
}
