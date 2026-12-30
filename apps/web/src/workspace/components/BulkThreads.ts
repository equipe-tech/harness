import type { ThreadId } from '@harness/contracts/ids'

import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import { failedItems } from '../bulk-threads.ts'
import type { BulkAction, BulkRun } from '../bulk-threads.ts'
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

export const bulkRunFailures = (h: H, runs: ReadonlyArray<BulkRun>) =>
  runs.flatMap((run) => {
    const { request, action, page } = run

    const failed = failedItems(run).map(({ id, title, error }) => ({
      id,
      title,
      note: error && threadChangeFailureText(error, 'archive'),
    }))

    return failed.length === 0
      ? []
      : [
          h.div
            .key(`failures-${request}`)
            .class('bulk-thread-report')
            .children(
              h.p
                .attr('role', 'alert')
                .children(`${counted(failed.length, 'thread')} not ${doneWording[action]}`),
              threadList(h, failed, { request, page }),
              h.div.class('panel-actions').children(dismiss(h, request, 'Dismiss')),
            ),
        ]
  })
