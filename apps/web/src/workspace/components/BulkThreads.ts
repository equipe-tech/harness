import type { ThreadId } from '@harness/contracts/ids'

import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import { failedItems } from '../bulk-threads.ts'
import type { BulkAction, bulkFailurePage } from '../bulk-threads.ts'
import { counted } from '../count-label.ts'
import { panelButton, panelPager } from './SidebarPanel.ts'
import { threadChangeFailureText } from './ThreadArchive.ts'

const dismiss = (h: H, request: number, label: string) =>
  panelButton(h, label, AppMessage.DismissedBulkThreads({ request }))

const pageSize = 50

type ListedThread = {
  readonly id: ThreadId
  readonly title: string
  readonly note: string | null
}

const threadList = (
  h: H,
  items: ReadonlyArray<ListedThread>,
  { request, page = 0 }: { readonly request: number; readonly page?: number | undefined },
) => [
  h.ul
    .key(`page-${page}`)
    .class('bulk-thread-items')
    .children(
      items
        .slice(page * pageSize, (page + 1) * pageSize)
        .map(({ id, title, note }) =>
          h.li
            .key(id)
            .children(
              h.span.class('truncate').attr('title', title).children(title),
              note !== null && h.span.children(note),
            ),
        ),
    ),
  items.length > pageSize &&
    panelPager(h, { first: page * pageSize, size: pageSize, total: items.length }, (first) =>
      AppMessage.PagedBulkThreads({ request, page: first / pageSize }),
    ).key('pager'),
]

const doneWording: Record<BulkAction, string> = {
  Pin: 'pinned',
  Unpin: 'unpinned',
  MarkRead: 'marked read',
  MarkUnread: 'marked unread',
  Archive: 'archived',
}

type FailurePage = NonNullable<ReturnType<typeof bulkFailurePage>>

const reportNavigation = (h: H, { reports, index, run }: FailurePage) => {
  const turn = (label: string, next: number) => {
    const report = reports[next]

    return panelButton(
      h,
      label,
      AppMessage.PickedBulkReport({ request: report?.request ?? run.request }),
      {
        disabled: report === undefined,
      },
    )
  }

  return (
    reports.length > 1 &&
    h.div
      .key('report-pager')
      .class('panel-pager')
      .attrs({ role: 'group', 'aria-label': 'Failure reports' })
      .children(
        turn('Previous report', index - 1),
        h.span.children(`${index + 1} of ${reports.length}`),
        turn('Next report', index + 1),
      )
  )
}

export const bulkRunFailures = (h: H, page: FailurePage) => {
  const { run } = page
  const { request, action } = run

  const failed = failedItems(run).map(({ id, title, error, refusal }) => ({
    id,
    title,
    note: refusal ?? (error && threadChangeFailureText(error, 'archive')),
  }))

  return [
    reportNavigation(h, page),
    h.div
      .key(`failures-${request}`)
      .class('bulk-thread-report')
      .children(
        h.p
          .attr('role', 'alert')
          .children(`${counted(failed.length, 'thread')} not ${doneWording[action]}`),
        threadList(h, failed, run),
        h.div.class('panel-actions').children(dismiss(h, request, 'Dismiss')),
      ),
  ]
}
