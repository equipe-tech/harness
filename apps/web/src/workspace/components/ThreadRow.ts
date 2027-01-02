import type { ThreadId } from '@harness/contracts/ids'
import type { PullRequestBadge } from '@harness/contracts/pull-request'
import type { PlacementSide } from '@harness/contracts/thread-placement'
import { threadTitleLimit } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'
import { icon, providerIcon } from '#components/Icon'
import { projectAvatar } from '#components/ProjectAvatar'
import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import { reasonLabel } from '../channel-attention.ts'
import type { InlineRename } from '../inline-rename.ts'
import { lifecycleBlock } from '../lifecycle-actions.ts'
import type { LifecycleAction } from '../lifecycle-actions.ts'
import { choices as lifecycle } from '../lifecycle-choices.ts'
import { badgeLabel } from '../pull-request-label.ts'
import { draggedReference } from '../reference-drag.ts'
import { leavesRow } from '../row-focus.ts'
import type { SideStatus } from '../side-chats.ts'
import { completedGroupIds } from '../sidebar-groups.ts'
import type { GroupAction } from '../sidebar-groups.ts'
import { selectableThread } from '../sidebar-selection.ts'
import type { SidebarSelection } from '../sidebar-selection.ts'
import { threadActionFailureText } from '../thread-organization.ts'
import type {
  ThreadAction,
  ThreadActionFailure,
  ThreadMenu,
  ThreadSubmenu,
} from '../thread-organization.ts'
import type { NeighborSides } from '../thread-placement.ts'
import { projectRowDetail, threadRowDetail } from '../thread-row-detail.ts'
import { threadRowId } from '../thread-row-gestures.ts'
import { lifecycleLabel, rowAge } from '../thread-row-time.ts'
import { archiveState, isArchived, isLifecycleHidden } from '../thread-summary.ts'
import { inlineRenameField } from './InlineRenameField.ts'
import { rowPullRequest } from './PullRequestMark.ts'
import { sideChatMark } from './SideChatMark.ts'
import type { ArchiveChange } from './ThreadArchive.ts'
import { threadRowMenu } from './ThreadRowMenu.ts'

export type ThreadRowState = {
  readonly sideStatuses?: ReadonlyMap<ThreadId, SideStatus>
  readonly inboxTexts?: Readonly<Record<string, string>>
  readonly stoppedOwners?: ReadonlySet<ThreadId>
  readonly completed?: ReadonlyArray<ThreadSummary>
  readonly lifecycleHold?: (id: ThreadId) => string | null
  readonly dragProjects?: ReadonlySet<string>
  readonly neighbors?: (thread: ThreadSummary) => NeighborSides
  readonly archives: Readonly<Record<string, ArchiveChange>>
  readonly sidebarNow: number | null
  readonly selected: ThreadId | null
  readonly overlaidSidebar?: boolean
  readonly selection?: SidebarSelection | null
  readonly threadMenu: ThreadMenu | null
  readonly threadRename: InlineRename | null
  readonly threadActionFailure: ThreadActionFailure | null
  readonly pullRequestBadges: Readonly<Record<string, PullRequestBadge>>
}

export type ThreadRowActions<M> = {
  readonly pickedThread: (id: ThreadId) => M
  readonly pickSelection?: (id: ThreadId, mode: 'Toggle' | 'Range') => M
  readonly groupAction?: (id: ThreadId, action: 'Move' | 'Remove') => M
  readonly pickedGroupAction?: (
    project: string,
    group: string,
    action: GroupAction,
    ids: ReadonlyArray<ThreadId>,
  ) => M
  readonly movedThread?: (id: ThreadId, side: PlacementSide) => M
  readonly requestedLifecycle?: (id: ThreadId, action: LifecycleAction) => M
  readonly groupingDisabled?: boolean
  readonly hoveredThread: (id: ThreadId | null) => M
  readonly archivedThread: ((id: ThreadId) => M) | false
  readonly unarchivedThread: ((id: ThreadId) => M) | false
  readonly deletedThread: ((id: ThreadId) => M) | false
  readonly changedThreadMenu: ((id: ThreadId, open: boolean, context: boolean) => M) | false
  readonly changedThreadSubmenu: (id: ThreadId, submenu: ThreadSubmenu, open: boolean) => M
  readonly pickedThreadAction: (id: ThreadId, action: ThreadAction) => M
  readonly editedThreadTitle: (title: string) => M
  readonly submittedThreadTitle: M
  readonly cancelledThreadRename: M
}

const rowTitle = (thread: ThreadSummary, tree: boolean) =>
  tree && thread.group && thread.pinnedAt !== undefined
    ? `${thread.title} · ${thread.group.name}`
    : thread.title

type PickState = 'Available' | 'Picked' | 'Unpicked' | null

const pickState = (thread: ThreadSummary, selection: ThreadRowState['selection']): PickState => {
  if (!selectableThread(thread) || (selection && selection.project !== thread.project)) {
    return null
  }

  if (!selection) {
    return 'Available'
  }

  return selection.expectedMemberships.some((entry) => entry.thread === thread.id)
    ? 'Picked'
    : 'Unpicked'
}

const activateRow =
  <M>(thread: ThreadSummary, actions: ThreadRowActions<M>, pick: PickState) =>
  ({ meta, ctrl, shift }: Html.PointerPayload) => {
    if (actions.pickSelection && (meta || ctrl || shift)) {
      return pick === null
        ? undefined
        : actions.pickSelection(thread.id, shift ? 'Range' : 'Toggle')
    }

    return actions.pickedThread(thread.id)
  }

const pickButton = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  pick: PickState,
  { pickSelection: select, groupingDisabled = false }: ThreadRowActions<M>,
) => {
  if (!select || pick === null) {
    return null
  }

  const pressed = pick === 'Picked'

  return h.button
    .class('thread-pick')
    .attrs({
      type: 'button',
      'aria-label': `Select ${thread.title}`,
      'aria-pressed': pressed ? 'true' : 'false',
      'data-selecting': pick === 'Available' ? undefined : '',
      ...describedHint(pressed ? 'Deselect thread' : 'Select thread'),
    })
    .disabled(groupingDisabled)
    .on('click', ({ shift }) => select(thread.id, shift ? 'Range' : 'Toggle'))
    .children(h.span.class('thread-pick-mark').children(pressed && icon(h, 'check')))
}

const rowAction = `row-action ${buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })}`

const lifecycleButton = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  { requestedLifecycle }: ThreadRowActions<M>,
  hold: string | null | undefined,
) => {
  if (!requestedLifecycle || !selectableThread(thread)) {
    return null
  }

  const action = thread.lifecycle?.state === 'Completed' ? 'Reopen' : 'Complete'
  const block = lifecycleBlock[action](thread) ?? hold ?? null

  return h.button
    .class(rowAction, leavesRow)
    .attrs({
      type: 'button',
      'aria-label': `${action} ${thread.title}`,
      ...describedHint(block ?? `${action} thread`),
    })
    .disabled(block !== null)
    .on('click', requestedLifecycle(thread.id, action))
    .children(icon(h, lifecycle[action].icon))
}

const archiveButton = <M>(h: Html.H<M>, thread: ThreadSummary, actions: ThreadRowActions<M>) => {
  const archived = isArchived(thread)
  const change = archived ? actions.unarchivedThread : actions.archivedThread

  if (change === false) {
    return null
  }

  return h.button
    .class(rowAction)
    .attrs({
      type: 'button',
      'aria-label': `${archived ? 'Unarchive' : 'Archive'} ${thread.title}`,
      ...describedHint(archived ? 'Unarchive thread' : 'Archive thread'),
    })
    .on('click', change(thread.id))
    .children(icon(h, archived ? 'unarchive' : 'archive'))
}

const archiveCompletedGroup = <M>(
  thread: ThreadSummary,
  { completed, threadMenu }: ThreadRowState,
  { pickedGroupAction }: ThreadRowActions<M>,
) => {
  if (!completed || threadMenu?.id !== thread.id || !thread.group || !pickedGroupAction) {
    return undefined
  }

  const ids = completedGroupIds(completed, thread.project, thread.group.id)

  return pickedGroupAction(thread.project, thread.group.id, 'ArchiveCompleted', ids)
}

const rowActions = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  actions: ThreadRowActions<M>,
  archiveDisabled: boolean,
  hold: string | null | undefined,
  options: View.Content<M, never> | null,
) => {
  const archive = archiveDisabled ? null : archiveButton(h, thread, actions)
  const complete = lifecycleButton(h, thread, actions, hold)

  return archive === null && complete === null && options === null
    ? null
    : h.span.class('row-actions').children(archive, complete, options)
}

const item = <M>(h: Html.H<M>, thread: ThreadSummary, position: number, count: number) =>
  h.li
    .key(`thread:${thread.id}`)
    .class('thread-entry')
    .attrs({
      id: threadRowId(thread.id),
      'data-window-key': `thread:${thread.id}`,
      'aria-posinset': String(position),
      'aria-setsize': String(count),
    })

const itemBody = <M>(h: Html.H<M>, tree: boolean) =>
  h.div.class(tree ? 'thread-item tree-row' : 'thread-item activity-row')

const renameRow = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  rename: InlineRename,
  actions: ThreadRowActions<M>,
  tree: boolean,
  position: number,
  count: number,
) =>
  item(h, thread, position, count).children(
    itemBody(h, tree).children(
      inlineRenameField(
        h,
        {
          label: `Rename ${thread.title}`,
          limit: threadTitleLimit,
          leading: [providerIcon(h, thread.provider)],
          rename,
        },
        {
          edited: actions.editedThreadTitle,
          submitted: actions.submittedThreadTitle,
          cancelled: actions.cancelledThreadRename,
        },
      ),
    ),
  )

const actionFailure = <M>(h: Html.H<M>, failure: ThreadActionFailure | null) =>
  failure !== null &&
  h.p.class('thread-row-error').attr('role', 'alert').children(threadActionFailureText(failure))

const dragAttributes = (thread: ThreadSummary, groups: boolean | undefined) =>
  selectableThread(thread)
    ? {
        ...draggedReference({ _tag: 'Thread', id: thread.id }),
        ...(groups && !isLifecycleHidden(thread) && { 'data-drag-thread': thread.id }),
      }
    : {}

export const ownsStopped = (
  { id, status }: ThreadSummary,
  { stoppedOwners }: Pick<ThreadRowState, 'stoppedOwners'>,
  tree: boolean,
) => stoppedOwners?.has(id) === true && !(tree && (status === 'Waiting' || status === 'Failed'))

const rowDetail = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  text: string,
  badge: PullRequestBadge | undefined,
  triaged: boolean,
  stopped: boolean,
) => {
  const status = stopped && thread.status === 'Idle' ? 'Waiting' : thread.status
  const announced = !triaged || text === threadRowDetail(thread, null)

  return h.span.class('thread-detail').children(
    !triaged && threadStatus(h, status),
    h.span
      .class('truncate')
      .attr('aria-hidden', announced ? 'true' : undefined)
      .children(text),
    !triaged && badge && rowPullRequest(h, badge, true),
  )
}

const rowContent = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  tree: boolean,
  age: string | null,
  detail: string | null,
  badge: PullRequestBadge | undefined,
  triaged: boolean,
  stopped: boolean,
) => [
  triaged ? threadStatus(h, thread.status) : providerIcon(h, thread.provider),
  h.span.class('thread-title').children(rowTitle(thread, tree)),
  detail === null && badge && rowPullRequest(h, badge),
  age !== null && h.span.class('row-age').children(age),
  !tree && !triaged && projectAvatar(h, thread.projectName),
  detail !== null && rowDetail(h, thread, detail, badge, triaged, stopped),
]

const rowDescription = (
  thread: ThreadSummary,
  detail: string | null,
  badge: PullRequestBadge | undefined,
  stopped: boolean,
) =>
  [
    thread.projectName,
    (stopped ? threadRowDetail(thread, null) : detail) ?? threadStatusLabel.Idle,
    stopped && reasonLabel.Stopped,
    lifecycleLabel(thread),
    badge && badgeLabel(badge),
  ]
    .filter(Boolean)
    .join(', ')

const listedRow = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  actions: ThreadRowActions<M>,
  tree: boolean,
  draggable: boolean | undefined,
  selected: boolean,
  pick: PickState,
  age: string | null,
  detail: string | null,
  menu: ThreadMenu | null,
  failure: ThreadActionFailure | null,
  position: number,
  count: number,
  archiveDisabled: boolean,
  badge: PullRequestBadge | undefined,
  archiveCompleted: M | undefined,
  triaged: boolean,
  hold: string | null | undefined,
  neighbors: NeighborSides | undefined,
  side: SideStatus | undefined,
  tooltip: string | undefined,
  stopped: boolean,
) => {
  const described = rowDescription(
    thread,
    tree ? detail : threadRowDetail(thread, null),
    badge,
    stopped,
  )

  const wrap = (children: View.Children<M, never>) =>
    item(h, thread, position, count)
      .on('pointerenter', ({ pointerType }) =>
        pointerType === 'mouse' ? actions.hoveredThread(thread.id) : undefined,
      )
      .on('pointerleave', actions.hoveredThread(null))
      .children(children)

  const area = itemBody(h, tree).attr('data-menu-open', menu !== null ? '' : undefined)

  const content = (options: View.Content<M, never> | null) => [
    h.button
      .class('thread-row')
      .attrs({
        type: 'button',
        ...dragAttributes(thread, draggable),
        'aria-current': selected ? 'true' : 'false',
        'data-status': thread.status,
        'data-detail': detail === null ? undefined : '',
        'data-triaged': triaged ? '' : undefined,
        'data-reason': stopped ? 'Stopped' : undefined,
        'aria-description': described,
        title: tooltip,
      })
      .on('click', activateRow(thread, actions, pick))
      .children(
        rowContent(h, thread, tree, age, detail, badge, triaged, stopped),
        sideChatMark(h, side),
      ),
    pickButton(h, thread, pick, actions),
    !thread.starting && rowActions(h, thread, actions, archiveDisabled, hold, options),
    actionFailure(h, failure),
  ]

  const changedMenu = actions.changedThreadMenu

  if (changedMenu === false) {
    return wrap([area.children(content(null))])
  }

  return threadRowMenu(
    h,
    { thread, menu, picked: pick === 'Picked', neighbors },
    {
      changedOpen: (open, fromRow) => changedMenu(thread.id, open, fromRow),
      changedSubmenu: (submenu, open) => actions.changedThreadSubmenu(thread.id, submenu, open),
      picked: (action) => actions.pickedThreadAction(thread.id, action),
      toggle: pick === null ? undefined : actions.pickSelection?.(thread.id, 'Toggle'),
      groupAction: actions.groupAction,
      archiveCompleted,
      movedThread: actions.movedThread,
      requestedLifecycle: actions.requestedLifecycle,
      groupingDisabled: actions.groupingDisabled,
      deleted: actions.deletedThread,
    },
    { wrap, area, content },
  )
}

const secondLine = (thread: ThreadSummary, state: ThreadRowState, tree: boolean) => {
  const text = state.inboxTexts?.[thread.id]

  if (text !== undefined || ownsStopped(thread, state, tree)) {
    return text ?? reasonLabel.Stopped
  }

  return tree ? projectRowDetail(thread, state.sidebarNow) : null
}

const rowMenu = ({ id }: ThreadSummary, { threadMenu }: ThreadRowState) =>
  threadMenu?.id === id ? threadMenu : null

const rowFailure = ({ id }: ThreadSummary, { threadActionFailure }: ThreadRowState) =>
  threadActionFailure?.id === id ? threadActionFailure : null

const rowTooltip = (
  thread: ThreadSummary,
  { selected, overlaidSidebar }: ThreadRowState,
  tree: boolean,
) => (selected === thread.id || overlaidSidebar ? rowTitle(thread, tree) : undefined)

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
        state.dragProjects?.has(thread.project),
        state.selected === thread.id,
        pickState(thread, state.selection),
        tree ? null : rowAge(thread, state.sidebarNow),
        secondLine(thread, state, tree),
        rowMenu(thread, state),
        rowFailure(thread, state),
        position,
        count,
        archiveState(thread, state.archives[thread.id]).archiveDisabled,
        state.pullRequestBadges[thread.id],
        archiveCompletedGroup(thread, state, actions),
        state.inboxTexts !== undefined,
        state.lifecycleHold?.(thread.id),
        rowMenu(thread, state) ? state.neighbors?.(thread) : undefined,
        state.sideStatuses?.get(thread.id),
        rowTooltip(thread, state, tree),
        ownsStopped(thread, state, tree),
      )
