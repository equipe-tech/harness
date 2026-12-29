import type { ThreadId } from '@harness/contracts/ids'
import type { PullRequestBadge } from '@harness/contracts/pull-request'
import type { PlacementSide } from '@harness/contracts/thread-placement'
import { threadTitleLimit } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'
import { providerIcon } from '#components/Icon'
import { icon } from '#components/Icon'
import { projectAvatar } from '#components/ProjectAvatar'
import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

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
import { activityAge, archiveState, isArchived, isLifecycleHidden } from '../thread-summary.ts'
import { inlineRenameField } from './InlineRenameField.ts'
import { rowPullRequest } from './PullRequestMark.ts'
import { sideChatMark } from './SideChatMark.ts'
import type { ArchiveChange } from './ThreadArchive.ts'
import { threadRowMenu } from './ThreadRowMenu.ts'
import { highlightedTitle } from './TitleHighlight.ts'

export type ThreadRowState = {
  readonly sideStatuses?: ReadonlyMap<ThreadId, SideStatus>
  readonly search?: string | null
  readonly inboxTexts?: Readonly<Record<string, string>>
  readonly completed?: ReadonlyArray<ThreadSummary>
  readonly lifecycleHold?: (id: ThreadId) => string | null
  readonly dragProjects?: ReadonlySet<string>
  readonly neighbors?: (thread: ThreadSummary) => NeighborSides
  readonly archives: Readonly<Record<string, ArchiveChange>>
  readonly sidebarNow: number | null
  readonly selected: ThreadId | null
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
  readonly changedThreadMenu: ((id: ThreadId, open: boolean) => M) | false
  readonly changedThreadSubmenu: (id: ThreadId, submenu: ThreadSubmenu, open: boolean) => M
  readonly pickedThreadAction: (id: ThreadId, action: ThreadAction) => M
  readonly editedThreadTitle: (title: string) => M
  readonly submittedThreadTitle: M
  readonly cancelledThreadRename: M
}

const wakeClock = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' })
const wakeDay = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })

const lifecycleTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
})

const rowAge = ({ lifecycle, lastActivityAt }: ThreadSummary, now: number | null) => {
  if (now === null) {
    return null
  }

  if (lifecycle?.state === 'Snoozed') {
    const { until } = lifecycle

    return until === undefined
      ? null
      : (until - now < 86_400_000 ? wakeClock : wakeDay).format(until)
  }

  const at = lifecycle?.state === 'Completed' ? lifecycle.at : lastActivityAt

  return at === null ? null : activityAge(at, now)
}

const lifecycleLabel = ({ lifecycle }: ThreadSummary) => {
  if (lifecycle?.state === 'Completed') {
    const reason = lifecycle.reason ? `, ${lifecycle.reason.toLowerCase()}` : ''

    return `Completed ${lifecycleTime.format(lifecycle.at)}${reason}`
  }

  if (lifecycle?.state === 'Snoozed') {
    return lifecycle.until === undefined
      ? 'Snoozed indefinitely'
      : `Snoozed until ${lifecycleTime.format(lifecycle.until)}`
  }

  return undefined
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
  menu: ThreadMenu | null,
  actions: ThreadRowActions<M>,
  archiveDisabled: boolean,
  pick: PickState,
  archiveCompleted: M | undefined,
  hold: string | null | undefined,
  neighbors: NeighborSides | undefined,
) => {
  const archive = archiveDisabled ? null : archiveButton(h, thread, actions)
  const changedMenu = actions.changedThreadMenu

  const options =
    changedMenu !== false &&
    threadRowMenu(
      h,
      { thread, menu, picked: pick === 'Picked', neighbors },
      {
        changedOpen: (open) => changedMenu(thread.id, open),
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
    )

  const complete = lifecycleButton(h, thread, actions, hold)

  return archive === null && complete === null && options === false
    ? null
    : h.span.class('row-actions').children(archive, complete, options)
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
      'data-window-key': `thread:${thread.id}`,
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
        leading: [providerIcon(h, thread.provider)],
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

const dragAttributes = (thread: ThreadSummary, groups: boolean | undefined) =>
  selectableThread(thread)
    ? {
        ...draggedReference({ _tag: 'Thread', id: thread.id }),
        ...(groups && !isLifecycleHidden(thread) && { 'data-drag-thread': thread.id }),
      }
    : {}

const rowDetail = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  text: string,
  badge: PullRequestBadge | undefined,
  triaged: boolean,
) => {
  const announced = !triaged || text === threadRowDetail(thread, null)

  return h.span.class('thread-detail').children(
    !triaged && threadStatus(h, thread.status),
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
  search: ThreadRowState['search'],
) => [
  triaged ? threadStatus(h, thread.status) : providerIcon(h, thread.provider),
  h.span.class('thread-title').children(highlightedTitle(h, rowTitle(thread, tree), search)),
  detail === null && badge && rowPullRequest(h, badge),
  age !== null && h.span.class('row-age').children(age),
  !tree && !triaged && projectAvatar(h, thread.projectName),
  detail !== null && rowDetail(h, thread, detail, badge, triaged),
]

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
  search: ThreadRowState['search'],
  hold: string | null | undefined,
  neighbors: NeighborSides | undefined,
  side: SideStatus | undefined,
) => {
  const title = rowTitle(thread, tree)

  const described = [
    thread.projectName,
    (tree ? detail : threadRowDetail(thread, null)) ?? threadStatusLabel.Idle,
    lifecycleLabel(thread),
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
          ...dragAttributes(thread, draggable),
          'aria-current': selected ? 'true' : 'false',
          'data-status': thread.status,
          'data-detail': detail === null ? undefined : '',
          'data-triaged': triaged ? '' : undefined,
          title: `${title} (${described})`,
        })
        .on('click', activateRow(thread, actions, pick))
        .children(
          rowContent(h, thread, tree, age, detail, badge, triaged, search),
          sideChatMark(h, side),
        ),
      pickButton(h, thread, pick, actions),
      !thread.starting &&
        rowActions(
          h,
          thread,
          menu,
          actions,
          archiveDisabled,
          pick,
          archiveCompleted,
          hold,
          neighbors,
        ),
      actionFailure(h, failure),
    )
}

const secondLine = (
  thread: ThreadSummary,
  { inboxTexts, sidebarNow }: ThreadRowState,
  tree: boolean,
) => inboxTexts?.[thread.id] ?? (tree ? projectRowDetail(thread, sidebarNow) : null)

const rowMenu = ({ id }: ThreadSummary, { threadMenu }: ThreadRowState) =>
  threadMenu?.id === id ? threadMenu : null

const rowFailure = ({ id }: ThreadSummary, { threadActionFailure }: ThreadRowState) =>
  threadActionFailure?.id === id ? threadActionFailure : null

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
        state.search,
        state.lifecycleHold?.(thread.id),
        rowMenu(thread, state) ? state.neighbors?.(thread) : undefined,
        state.sideStatuses?.get(thread.id),
      )
