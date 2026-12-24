import type { ThreadId } from '@harness/contracts/ids'
import type { PullRequestBadge } from '@harness/contracts/pull-request'
import { threadTitleLimit } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { providerIcon } from '#components/Icon'
import { icon } from '#components/Icon'
import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import type { InlineRename } from '../inline-rename.ts'
import { badgeLabel } from '../pull-request-label.ts'
import { threadActionFailureText } from '../thread-organization.ts'
import type { ThreadAction, ThreadActionFailure, ThreadMenu } from '../thread-organization.ts'
import { activityAge, archiveState, isArchived } from '../thread-summary.ts'
import { inlineRenameField } from './InlineRenameField.ts'
import { rowPullRequest } from './PullRequestMark.ts'
import type { ArchiveChange } from './ThreadArchive.ts'
import { threadRowMenu } from './ThreadRowMenu.ts'

export type ThreadRowState = {
  readonly archives: Readonly<Record<string, ArchiveChange>>
  readonly sidebarNow: number | null
  readonly selected: ThreadId | null
  readonly threadMenu: ThreadMenu | null
  readonly threadRename: InlineRename | null
  readonly threadActionFailure: ThreadActionFailure | null
  readonly pullRequestBadges: Readonly<Record<string, PullRequestBadge>>
}

export type ThreadRowActions<M> = {
  readonly pickedThread: (id: ThreadId) => M
  readonly hoveredThread: (id: ThreadId | null) => M
  readonly archivedThread: ((id: ThreadId) => M) | false
  readonly unarchivedThread: ((id: ThreadId) => M) | false
  readonly deletedThread: ((id: ThreadId) => M) | false
  readonly changedThreadMenu: ((id: ThreadId, open: boolean) => M) | false
  readonly pickedThreadAction: (id: ThreadId, action: ThreadAction) => M
  readonly editedThreadTitle: (title: string) => M
  readonly submittedThreadTitle: M
  readonly cancelledThreadRename: M
}

const rowAge = (thread: ThreadSummary, now: number | null) =>
  thread.lastActivityAt !== null && now !== null ? activityAge(thread.lastActivityAt, now) : null

const rowTitle = (thread: ThreadSummary, tree: boolean) =>
  tree && thread.group && thread.pinnedAt !== undefined
    ? `${thread.title} · ${thread.group.name}`
    : thread.title

const avatar = <M>(h: Html.H<M>, thread: ThreadSummary) =>
  h.span
    .class('avatar')
    .attr('aria-hidden', 'true')
    .children(thread.projectName.slice(0, 1).toUpperCase())

const archiveButton = <M>(h: Html.H<M>, thread: ThreadSummary, actions: ThreadRowActions<M>) => {
  const archived = isArchived(thread)
  const change = archived ? actions.unarchivedThread : actions.archivedThread

  if (change === false) {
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
  menu: ThreadMenu | null,
  actions: ThreadRowActions<M>,
  archiveDisabled: boolean,
) => {
  const archive = archiveDisabled ? null : archiveButton(h, thread, actions)
  const changedMenu = actions.changedThreadMenu

  const options =
    changedMenu !== false &&
    threadRowMenu(
      h,
      { thread, menu, archiveDisabled },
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

const item = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  tree: boolean,
  position: number,
  count: number,
) =>
  h.li
    .key(`thread:${thread.id}`)
    .class(tree ? 'thread-item tree-row' : 'thread-item activity-row')
    .attrs({
      'data-sidebar-key': `thread:${thread.id}`,
      'aria-posinset': String(position),
      'aria-setsize': String(count),
    })

const renameRow = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  rename: InlineRename,
  actions: ThreadRowActions<M>,
  tree: boolean,
  position: number,
  count: number,
) =>
  item(h, thread, tree, position, count).children(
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

const actionFailure = <M>(h: Html.H<M>, failure: ThreadActionFailure | null) =>
  failure !== null &&
  h.p.class('thread-row-error').attr('role', 'alert').children(threadActionFailureText(failure))

const listedRow = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  actions: ThreadRowActions<M>,
  tree: boolean,
  selected: boolean,
  age: string | null,
  menu: ThreadMenu | null,
  failure: ThreadActionFailure | null,
  position: number,
  count: number,
  archiveDisabled: boolean,
  badge: PullRequestBadge | undefined,
) => {
  const time = age !== null && h.span.class('row-age').children(age)
  const title = rowTitle(thread, tree)

  const described = [
    thread.projectName,
    threadStatusLabel[thread.status],
    badge && badgeLabel(badge),
  ]
    .filter(Boolean)
    .join(', ')

  return item(h, thread, tree, position, count)
    .attr('data-menu-open', menu !== null ? '' : undefined)
    .on('pointerenter', ({ pointerType }) =>
      pointerType === 'mouse' ? actions.hoveredThread(thread.id) : undefined,
    )
    .on('pointerleave', actions.hoveredThread(null))
    .children(
      h.button
        .class('thread-row')
        .attrs({
          type: 'button',
          'aria-current': selected ? 'true' : 'false',
          'data-status': thread.status,
          title: `${title} (${described})`,
        })
        .on('click', actions.pickedThread(thread.id))
        .children(
          tree && h.span.class('tree-branch').attr('aria-hidden', 'true'),
          providerIcon(h, thread.provider),
          h.span.class('thread-title').children(title),
          badge && rowPullRequest(h, badge),
          ...(tree
            ? [thread.status === 'Idle' ? time : threadStatus(h, thread.status)]
            : [time, avatar(h, thread)]),
        ),
      !thread.starting && rowActions(h, thread, menu, actions, archiveDisabled),
      actionFailure(h, failure),
    )
}

export const threadRow = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  state: ThreadRowState,
  actions: ThreadRowActions<M>,
  tree: boolean,
  position: number,
  count: number,
) =>
  state.threadRename?.target === thread.id
    ? renameRow(h, thread, state.threadRename, actions, tree, position, count)
    : h.lazy(
        listedRow<M>,
        thread,
        actions,
        tree,
        state.selected === thread.id,
        tree && thread.status !== 'Idle' ? null : rowAge(thread, state.sidebarNow),
        state.threadMenu?.id === thread.id ? state.threadMenu : null,
        state.threadActionFailure?.id === thread.id ? state.threadActionFailure : null,
        position,
        count,
        archiveState(thread, state.archives[thread.id]).archiveDisabled,
        state.pullRequestBadges[thread.id],
      )
