import type { ThreadId } from '@harness/contracts/ids'
import { threadTitleLimit } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { providerIcon } from '#components/Icon'
import { icon } from '#components/Icon'
import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import type { InlineRename } from '../inline-rename.ts'
import { threadActionFailureText } from '../thread-organization.ts'
import type { ThreadAction, ThreadActionFailure, ThreadMenu } from '../thread-organization.ts'
import { activityAge, isArchived } from '../thread-summary.ts'
import { inlineRenameField } from './InlineRenameField.ts'
import { threadRowMenu } from './ThreadRowMenu.ts'

export type ThreadRowState = {
  readonly sidebarNow: number | null
  readonly selected: ThreadId | null
  readonly threadMenu: ThreadMenu | null
  readonly threadRename: InlineRename | null
  readonly threadActionFailure: ThreadActionFailure | null
}

export type ThreadRowActions<M> = {
  readonly pickedThread: (id: ThreadId) => M
  readonly archivedThread: ((id: ThreadId) => M) | false
  readonly unarchivedThread: ((id: ThreadId) => M) | false
  readonly deletedThread: ((id: ThreadId) => M) | false
  readonly changedThreadMenu: ((id: ThreadId, open: boolean) => M) | false
  readonly pickedThreadAction: (id: ThreadId, action: ThreadAction) => M
  readonly editedThreadTitle: (title: string) => M
  readonly submittedThreadTitle: M
  readonly cancelledThreadRename: M
}

const rowAge = <M>(h: Html.H<M>, thread: ThreadSummary, now: number | null) =>
  thread.lastActivityAt !== null &&
  now !== null &&
  h.span.class('row-age').children(activityAge(thread.lastActivityAt, now))

const avatar = <M>(h: Html.H<M>, thread: ThreadSummary) =>
  h.span
    .class('avatar')
    .attr('aria-hidden', 'true')
    .children(thread.projectName.slice(0, 1).toUpperCase())

const openRun = (thread: ThreadSummary) =>
  thread.status === 'Running' || thread.status === 'Waiting'

const archiveButton = <M>(h: Html.H<M>, thread: ThreadSummary, actions: ThreadRowActions<M>) => {
  const archived = isArchived(thread)
  const change = archived ? actions.unarchivedThread : actions.archivedThread

  if (change === false || (!archived && openRun(thread))) {
    return null
  }

  return h.button
    .class(`row-action ${buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })}`)
    .attrs({
      type: 'button',
      'aria-label': `${archived ? 'Unarchive' : 'Archive'} ${thread.title}`,
      title: archived ? 'Unarchive thread' : 'Archive thread',
    })
    .on('click', change(thread.id))
    .children(icon(h, archived ? 'unarchive' : 'archive'))
}

const rowActions = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  state: ThreadRowState,
  actions: ThreadRowActions<M>,
) => {
  const archive = archiveButton(h, thread, actions)
  const changedMenu = actions.changedThreadMenu
  const menu = state.threadMenu?.id === thread.id ? state.threadMenu : null

  const options =
    changedMenu !== false &&
    threadRowMenu(
      h,
      { thread, menu, openRun: openRun(thread) },
      {
        changedOpen: (open) => changedMenu(thread.id, open),
        picked: (action) => actions.pickedThreadAction(thread.id, action),
        archived: actions.archivedThread,
        unarchived: actions.unarchivedThread,
        deleted: actions.deletedThread,
      },
    )

  return archive === null && options === false
    ? null
    : h.span.class('row-actions').children(archive, options)
}

const renameRow = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  rename: InlineRename,
  actions: ThreadRowActions<M>,
  tree: boolean,
) =>
  h.li
    .key(thread.id)
    .class(tree ? 'thread-item tree-row' : 'thread-item activity-row')
    .children(
      inlineRenameField(
        h,
        {
          label: `Rename ${thread.title}`,
          limit: threadTitleLimit,
          leading: [
            tree && h.span.class('tree-branch').attr('aria-hidden', 'true'),
            providerIcon(h, thread.provider),
          ],
          rename,
        },
        {
          edited: actions.editedThreadTitle,
          submitted: actions.submittedThreadTitle,
          cancelled: actions.cancelledThreadRename,
        },
      ),
    )

const actionFailure = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  failure: ThreadActionFailure | null,
) =>
  failure?.id === thread.id &&
  h.p.class('thread-row-error').attr('role', 'alert').children(threadActionFailureText(failure))

export const threadRow = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  state: ThreadRowState,
  actions: ThreadRowActions<M>,
  tree: boolean,
) => {
  if (state.threadRename?.target === thread.id) {
    return renameRow(h, thread, state.threadRename, actions, tree)
  }

  return h.li
    .key(thread.id)
    .class(tree ? 'thread-item tree-row' : 'thread-item activity-row')
    .attr('data-menu-open', state.threadMenu?.id === thread.id ? '' : undefined)
    .children(
      h.button
        .class('thread-row')
        .attrs({
          type: 'button',
          'aria-current': state.selected === thread.id ? 'true' : 'false',
          'data-status': thread.status,
          title: `${thread.title} (${thread.projectName}, ${threadStatusLabel[thread.status]})`,
        })
        .on('click', actions.pickedThread(thread.id))
        .children(
          tree && h.span.class('tree-branch').attr('aria-hidden', 'true'),
          providerIcon(h, thread.provider),
          h.span.class('thread-title').children(thread.title),
          ...(tree
            ? [
                thread.status === 'Idle'
                  ? rowAge(h, thread, state.sidebarNow)
                  : threadStatus(h, thread.status),
              ]
            : [rowAge(h, thread, state.sidebarNow), avatar(h, thread)]),
        ),
      rowActions(h, thread, state, actions),
      actionFailure(h, thread, state.threadActionFailure),
    )
}
