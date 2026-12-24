import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'
import { Menu } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import type { LifecycleAction } from '../lifecycle-actions.ts'
import { lifecycleChoices } from '../lifecycle-choices.ts'
import { selectableThread } from '../sidebar-selection.ts'
import type { ThreadAction, ThreadMenu } from '../thread-organization.ts'
import { canMarkUnread, isArchived } from '../thread-summary.ts'

type ThreadRowMenu = {
  readonly thread: ThreadSummary
  readonly menu: ThreadMenu | null
  readonly archiveDisabled: boolean
  readonly picked: boolean
}

type ThreadRowMenuActions<M> = {
  readonly changedOpen: (open: boolean) => M
  readonly picked: (action: ThreadAction) => M
  readonly toggle: M | undefined
  readonly archiveCompleted: M | undefined
  readonly groupAction: ((id: ThreadId, action: 'Move' | 'Remove') => M) | undefined
  readonly requestedLifecycle: ((id: ThreadId, action: LifecycleAction) => M) | undefined
  readonly groupingDisabled: boolean | undefined
  readonly archived: ((id: ThreadId) => M) | false
  readonly unarchived: ((id: ThreadId) => M) | false
  readonly deleted: ((id: ThreadId) => M) | false
}

type Choice<M> = {
  readonly value: string
  readonly label: string
  readonly icon: IconName
  readonly message: M
  readonly disabled?: boolean
  readonly danger?: boolean
}

const copying = <M>(
  menu: ThreadMenu | null,
  picked: ThreadRowMenuActions<M>['picked'],
): ReadonlyArray<Choice<M>> => [
  {
    value: 'CopyReference',
    label: 'Copy thread reference',
    icon: 'copy',
    message: picked('CopyReference'),
  },
  {
    value: 'CopyPath',
    label: 'Copy path',
    icon: 'copy',
    message: picked('CopyPath'),
    disabled: (menu?.location ?? null) === null,
  },
  {
    value: 'CopyBranch',
    label: 'Copy branch name',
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

const organizing = <M>(
  { thread, menu }: ThreadRowMenu,
  picked: ThreadRowMenuActions<M>['picked'],
): ReadonlyArray<Choice<M>> => [
  ...copying(menu, picked),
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
  ...pinning(thread, picked),
  { value: 'Reveal', label: 'Open in file manager', icon: 'folder', message: picked('Reveal') },
]

const grouping = <M>(
  { thread, picked }: ThreadRowMenu,
  { toggle, groupAction, archiveCompleted, groupingDisabled = false }: ThreadRowMenuActions<M>,
): ReadonlyArray<Choice<M>> => {
  if (!selectableThread(thread)) {
    return []
  }

  const choices: Array<Choice<M>> = []

  if (archiveCompleted !== undefined) {
    choices.push({
      value: 'ArchiveCompleted',
      label: 'Archive completed in group…',
      icon: 'archive',
      message: archiveCompleted,
    })
  }

  if (toggle !== undefined) {
    choices.push({
      value: 'Select',
      label: picked ? 'Deselect' : 'Select',
      icon: 'circleCheck',
      message: toggle,
    })
  }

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

  return choices.map((choice) => ({ ...choice, disabled: groupingDisabled }))
}

const lifecycle = <M>(
  { thread }: ThreadRowMenu,
  { requestedLifecycle }: ThreadRowMenuActions<M>,
): ReadonlyArray<Choice<M>> =>
  requestedLifecycle && selectableThread(thread)
    ? lifecycleChoices([thread], true).map((choice) => ({
        ...choice,
        message: requestedLifecycle(thread.id, choice.value),
      }))
    : []

const removal = <M>(
  { thread, archiveDisabled }: ThreadRowMenu,
  actions: ThreadRowMenuActions<M>,
): ReadonlyArray<Choice<M>> => {
  const archived = isArchived(thread)
  const change = archived ? actions.unarchived : actions.archived

  return [
    ...(change === false
      ? []
      : [
          {
            value: archived ? 'Unarchive' : 'Archive',
            label: archived ? 'Unarchive' : 'Archive',
            icon: archived ? ('unarchive' as const) : ('archive' as const),
            message: change(thread.id),
            disabled: archiveDisabled,
          },
        ]),
    ...(actions.deleted === false
      ? []
      : [
          {
            value: 'Delete',
            label: 'Delete',
            icon: 'trash' as const,
            message: actions.deleted(thread.id),
            danger: true,
          },
        ]),
  ]
}

export const threadRowMenu = <M>(
  h: Html.H<M>,
  row: ThreadRowMenu,
  actions: ThreadRowMenuActions<M>,
) => {
  const choices = [
    ...lifecycle(row, actions),
    ...grouping(row, actions),
    ...organizing(row, actions.picked),
    ...removal(row, actions),
  ]

  const byValue = new Map(choices.map((choice) => [choice.value, choice.message]))
  const { thread } = row

  return Menu(h, {
    key: `thread-menu-${thread.id}`,
    props: {
      open: row.menu !== null,
      items: choices.map(({ value, label, disabled }) => ({
        value,
        label,
        disabled: disabled === true,
      })),
      side: 'bottom',
      align: 'end',
      sideOffset: 4,
    },
    onEmit: {
      RequestedOpen: () => actions.changedOpen(true),
      RequestedClose: () => actions.changedOpen(false),
      Picked: ({ value }) => byValue.get(value),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    },
    view: (menu) =>
      h.span.class('thread-menu').children(
        menu
          .trigger({
            element: h.button
              .class(`row-action ${buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })}`)
              .attrs({ 'aria-label': `${thread.title} options`, title: 'Thread options' }),
          })
          .children(icon(h, 'more')),
        menu.mounted &&
          menu.positioner(h.div.class('menu-positioner')).children(
            menu.popup(h.div.class('menu thread-row-menu')).children(
              choices.map((choice) =>
                menu
                  .item({
                    element: h.div
                      .key(choice.value)
                      .class(choice.danger === true ? 'menu-item menu-item-danger' : 'menu-item'),
                    value: choice.value,
                  })
                  .children(icon(h, choice.icon), h.span.class('truncate').children(choice.label)),
              ),
            ),
          ),
      ),
  })
}
