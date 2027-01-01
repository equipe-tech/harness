import type { ThreadId } from '@harness/contracts/ids'
import type { PlacementSide } from '@harness/contracts/thread-placement'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import type { LifecycleAction } from '../lifecycle-actions.ts'
import { lifecycleChoices } from '../lifecycle-choices.ts'
import { selectableThread } from '../sidebar-selection.ts'
import type { ThreadAction, ThreadMenu, ThreadSubmenu } from '../thread-organization.ts'
import type { NeighborSides } from '../thread-placement.ts'
import { canMarkUnread, isArchived } from '../thread-summary.ts'
import { choiceMenu, choiceSections } from './ChoiceMenu.ts'
import type { Choice, MenuOwner } from './ChoiceMenu.ts'

type ThreadRowMenu = {
  readonly thread: ThreadSummary
  readonly menu: ThreadMenu | null
  readonly picked: boolean
  readonly neighbors: NeighborSides | undefined
}

type ThreadRowMenuActions<M> = {
  readonly changedOpen: (open: boolean, context: boolean) => M
  readonly changedSubmenu: (submenu: ThreadSubmenu, open: boolean) => M
  readonly picked: (action: ThreadAction) => M
  readonly toggle: M | undefined
  readonly archiveCompleted: M | undefined
  readonly groupAction: ((id: ThreadId, action: 'Move' | 'Remove') => M) | undefined
  readonly movedThread: ((id: ThreadId, side: PlacementSide) => M) | undefined
  readonly requestedLifecycle: ((id: ThreadId, action: LifecycleAction) => M) | undefined
  readonly groupingDisabled: boolean | undefined
  readonly revealsFolders: false | undefined
  readonly deleted: ((id: ThreadId) => M) | false
}

const copying = <M>(
  menu: ThreadMenu | null,
  picked: ThreadRowMenuActions<M>['picked'],
): ReadonlyArray<Choice<M>> => [
  {
    value: 'CopyReference',
    label: 'Thread reference',
    icon: 'copy',
    message: picked('CopyReference'),
  },
  {
    value: 'CopyPath',
    label: 'Path',
    icon: 'folder',
    message: picked('CopyPath'),
    disabled: (menu?.location ?? null) === null,
  },
  {
    value: 'CopyBranch',
    label: 'Branch name',
    icon: 'branch',
    message: picked('CopyBranch'),
    disabled: (menu?.location?.branch ?? null) === null,
  },
]

const pinning = <M>(
  thread: ThreadSummary,
  picked: ThreadRowMenuActions<M>['picked'],
): ReadonlyArray<Choice<M>> => {
  const pinned = thread.pinnedAt !== undefined

  return isArchived(thread)
    ? []
    : [
        {
          value: pinned ? 'Unpin' : 'Pin',
          label: pinned ? 'Unpin' : 'Pin to top',
          icon: 'pin',
          message: picked(pinned ? 'Unpin' : 'Pin'),
        },
      ]
}

const naming = <M>(
  { thread }: ThreadRowMenu,
  picked: ThreadRowMenuActions<M>['picked'],
): ReadonlyArray<Choice<M>> => [
  ...pinning(thread, picked),
  { value: 'Rename', label: 'Rename thread', icon: 'pen', message: picked('Rename') },
  ...(canMarkUnread(thread)
    ? [
        {
          value: 'MarkUnread',
          label: 'Mark as unread',
          icon: 'circle' as const,
          message: picked('MarkUnread'),
        },
      ]
    : []),
]

const nested = <M>(
  { menu }: ThreadRowMenu,
  { changedSubmenu }: ThreadRowMenuActions<M>,
  submenu: ThreadSubmenu,
  icon: NonNullable<Choice<M>['icon']>,
  choices: ReadonlyArray<Choice<M>>,
): ReadonlyArray<Choice<M>> =>
  choices.length < 2
    ? choices
    : [
        {
          value: submenu,
          label: submenu,
          icon,
          message: undefined,
          submenu: {
            open: menu?.submenu === submenu,
            changed: (open) => changedSubmenu(submenu, open),
            choices,
          },
        },
      ]

const selecting = <M>(
  { thread, picked }: ThreadRowMenu,
  { toggle, groupingDisabled = false }: ThreadRowMenuActions<M>,
): ReadonlyArray<Choice<M>> =>
  toggle === undefined || !selectableThread(thread)
    ? []
    : [
        {
          value: 'Select',
          label: picked ? 'Deselect' : 'Select',
          icon: 'circleCheck',
          message: toggle,
          disabled: groupingDisabled,
        },
      ]

const grouping = <M>(
  { thread }: ThreadRowMenu,
  { groupAction, archiveCompleted, groupingDisabled = false }: ThreadRowMenuActions<M>,
): ReadonlyArray<Choice<M>> => {
  if (!selectableThread(thread)) {
    return []
  }

  const choices: Array<Choice<M>> = []

  if (groupAction) {
    choices.push({
      value: 'Move',
      label: thread.group ? 'Move to group…' : 'Add to group…',
      icon: 'folderPlus',
      message: groupAction(thread.id, 'Move'),
    })

    if (thread.group) {
      choices.push({
        value: 'Remove',
        label: 'Remove from group',
        icon: 'remove',
        message: groupAction(thread.id, 'Remove'),
      })
    }
  }

  if (archiveCompleted !== undefined) {
    choices.push({
      value: 'ArchiveCompleted',
      label: 'Archive completed in group',
      icon: 'archive',
      message: archiveCompleted,
    })
  }

  return choices.map((choice) => ({ ...choice, disabled: groupingDisabled }))
}

const lifecycle = <M>(
  { thread }: ThreadRowMenu,
  { requestedLifecycle }: ThreadRowMenuActions<M>,
): ReadonlyArray<Choice<M>> =>
  requestedLifecycle && selectableThread(thread)
    ? lifecycleChoices([thread], true)
        .filter(({ value }) => value !== 'Complete' && value !== 'Reopen')
        .map((choice) => ({ ...choice, message: requestedLifecycle(thread.id, choice.value) }))
    : []

const placing = <M>(
  { thread, neighbors }: ThreadRowMenu,
  { movedThread, groupingDisabled = false }: ThreadRowMenuActions<M>,
): ReadonlyArray<Choice<M>> =>
  movedThread === undefined || neighbors === undefined || neighbors === 'None'
    ? []
    : [
        {
          value: 'MoveUp',
          label: 'Move up',
          icon: 'chevronUp',
          message: movedThread(thread.id, 'Above'),
          disabled: groupingDisabled || neighbors === 'Below',
        },
        {
          value: 'MoveDown',
          label: 'Move down',
          icon: 'chevronDown',
          message: movedThread(thread.id, 'Below'),
          disabled: groupingDisabled || neighbors === 'Above',
        },
      ]

const revealing = <M>({
  picked,
  revealsFolders,
}: ThreadRowMenuActions<M>): ReadonlyArray<Choice<M>> =>
  revealsFolders === false
    ? []
    : [
        {
          value: 'Reveal',
          label: 'Open in file manager',
          icon: 'folder',
          message: picked('Reveal'),
        },
      ]

const removal = <M>(
  { thread }: ThreadRowMenu,
  { deleted }: ThreadRowMenuActions<M>,
): ReadonlyArray<Choice<M>> =>
  deleted === false
    ? []
    : [
        {
          value: 'Delete',
          label: 'Delete',
          icon: 'trash',
          message: deleted(thread.id),
          danger: true,
        },
      ]

export const threadRowMenu = <M>(
  h: Html.H<M>,
  row: ThreadRowMenu,
  actions: ThreadRowMenuActions<M>,
  owner: MenuOwner<M>,
) => {
  const { thread, menu } = row
  const { picked } = actions

  const choices = choiceSections([
    naming(row, picked),
    placing(row, actions),
    lifecycle(row, actions),
    [
      ...selecting(row, actions),
      ...nested(row, actions, 'Group', 'stack', grouping(row, actions)),
      ...nested(row, actions, 'Copy', 'copy', copying(menu, picked)),
      ...revealing(actions),
    ],
    removal(row, actions),
  ])

  return choiceMenu(h, {
    key: `thread-menu-${thread.id}`,
    open: menu !== null,
    disabled: thread.starting === true,
    label: `${thread.title} options`,
    title: 'Thread options',
    look: `row-action ${buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })}`,
    wrapperClass: 'thread-menu',
    content: icon(h, 'more'),
    choices,
    changed: actions.changedOpen,
    context: menu?.context === true,
    owner,
  })
}
