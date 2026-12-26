import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { providerIcon } from '#components/Icon'

import { threadChangeFailureText } from '../../workspace/components/ThreadArchive.ts'
import type { ArchiveChange } from '../../workspace/components/ThreadArchive.ts'
import { activityAge } from '../../workspace/thread-summary.ts'
import { ThreadRulesSection } from './ThreadRulesSection.ts'
import { WorkerLimitSection } from './WorkerLimitSection.ts'

type ThreadsPage = {
  readonly threads: ReadonlyArray<ThreadSummary>
  readonly archives: Readonly<Record<string, ArchiveChange>>
  readonly now: number | null
  readonly live: boolean
}

type ThreadsPageActions<M> = {
  readonly unarchived: (id: ThreadId) => M
  readonly deleted: (id: ThreadId) => M
}

const archivedWhen = ({ projectName, archivedAt }: ThreadSummary, now: number | null) =>
  archivedAt === undefined || now === null
    ? projectName
    : `${projectName}, archived ${activityAge(archivedAt, now)} ago`

const archivedRow = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  { archives, now, live }: ThreadsPage,
  actions: ThreadsPageActions<M>,
) => {
  const change = archives[thread.id]
  const busy = !live || change?.sending === true

  return h.li
    .key(thread.id)
    .class('settings-row archived-row')
    .children(
      providerIcon(h, thread.provider),
      h.div
        .class('settings-row-text')
        .children(
          h.span.class('settings-row-title settings-strong truncate').children(thread.title),
          h.span.class('settings-row-detail truncate').children(archivedWhen(thread, now)),
          change?.error !== null &&
            change?.error !== undefined &&
            h.span
              .class('settings-row-error')
              .attr('role', 'alert')
              .children(threadChangeFailureText(change.error, 'archive')),
        ),
      h.button
        .class(buttonClass({ variant: 'secondary', size: 'xs' }))
        .attrs({ type: 'button', 'aria-label': `Unarchive ${thread.title}` })
        .disabled(busy)
        .on('click', actions.unarchived(thread.id))
        .children('Unarchive'),
      h.button
        .class(buttonClass({ variant: 'destructive', size: 'xs' }))
        .attrs({ type: 'button', 'aria-label': `Delete ${thread.title}` })
        .disabled(busy)
        .on('click', actions.deleted(thread.id))
        .children('Delete'),
    )
}

export const threadsPage = <M>(h: Html.H<M>, page: ThreadsPage, actions: ThreadsPageActions<M>) =>
  h.div.class('settings-page').children(
    h.h1.class('settings-title').children('Threads'),
    ThreadRulesSection(h, { props: { live: page.live } }),
    WorkerLimitSection(h, { props: { live: page.live } }),
    h.section
      .class('settings-section')
      .attr('aria-labelledby', 'settings-archived')
      .children(
        h.h2.class('settings-section-title').attr('id', 'settings-archived').children('Archived'),
        page.threads.length > 0
          ? h.ul
              .class('settings-rows')
              .children(page.threads.map((thread) => archivedRow(h, thread, page, actions)))
          : h.div
              .class('settings-rows')
              .children(
                h.p.class('settings-row settings-row-empty').children('No archived threads.'),
              ),
      ),
  )
