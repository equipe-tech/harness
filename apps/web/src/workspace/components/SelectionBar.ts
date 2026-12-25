import type { Workspace } from '@harness/contracts/workspace-rpc'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import { bulkLabels, eligibleCount } from '../bulk-threads.ts'
import type { BulkAction, BulkPlan } from '../bulk-threads.ts'
import { lifecycleChoices } from '../lifecycle-choices.ts'
import type { SidebarSelection } from '../sidebar-selection.ts'
import { choiceMenu } from './ChoiceMenu.ts'
import type { Choice } from './ChoiceMenu.ts'

type Plans = (action: BulkAction) => BulkPlan

type SelectionChoice = Choice<typeof AppMessage.Type>

type Selected = {
  readonly selection: SidebarSelection
  readonly plans: Plans | null
  readonly menuOpen: boolean
  readonly busy: boolean
}

const menuKey = 'selection-options'

export const selectionMenuOpen = (groupMenu: string | null) => groupMenu === menuKey

const control = buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })

const shortcuts = [
  { value: 'Complete', label: 'Complete', glyph: 'circleCheck' },
  { value: 'Snooze', label: 'Snooze', glyph: 'history' },
  { value: 'Archive', label: 'Archive', glyph: 'archive' },
] as const

const bulkChoice = (plan: BulkPlan, glyph: IconName): ReadonlyArray<SelectionChoice> => {
  const eligible = eligibleCount(plan)

  if (eligible === 0) {
    return []
  }

  const count = eligible < plan.items.length ? ` (${eligible})` : ''
  const label = `${bulkLabels[plan.action]}${count}${plan.action === 'Archive' ? '…' : ''}`

  return [
    {
      value: plan.action,
      label,
      icon: glyph,
      message: AppMessage.RequestedBulkThreads({ plan }),
    },
  ]
}

const lifecycle = (
  { threads }: Workspace,
  { expectedMemberships }: SidebarSelection,
): ReadonlyArray<SelectionChoice> => {
  const ids = expectedMemberships.map(({ thread }) => thread)
  const selected = new Set(ids)
  const rows = threads.filter((row) => selected.has(row.id))

  return lifecycleChoices(rows, false).map((choice) => ({
    ...choice,
    message: AppMessage.RequestedLifecycle({ action: choice.value, ids }),
  }))
}

const grouping = ({ expectedMemberships }: SidebarSelection): ReadonlyArray<SelectionChoice> => {
  const grouped = expectedMemberships.some(({ group }) => group !== null)

  return [
    {
      value: 'Move',
      label: 'Move to group…',
      icon: 'folder',
      message: AppMessage.RequestedSelectionGroup({ action: 'Move' }),
    },
    {
      value: 'Create',
      label: 'New group…',
      icon: 'folderPlus',
      message: AppMessage.RequestedSelectionGroup({ action: 'Create' }),
    },
    ...(grouped
      ? [
          {
            value: 'Remove',
            label: 'Remove from group',
            icon: 'remove' as const,
            message: AppMessage.RequestedSelectionGroup({ action: 'Remove' }),
          },
        ]
      : []),
  ]
}

const divided = (sections: ReadonlyArray<ReadonlyArray<SelectionChoice>>) =>
  sections
    .filter((section) => section.length > 0)
    .flatMap((section, index) =>
      section.map((choice, position) => ({ ...choice, divided: index > 0 && position === 0 })),
    )

const selectionChoices = (workspace: Workspace, selection: SidebarSelection, plans: Plans) =>
  divided([
    lifecycle(workspace, selection),
    [
      ...bulkChoice(plans('Pin'), 'pin'),
      ...bulkChoice(plans('Unpin'), 'pin'),
      ...bulkChoice(plans('MarkRead'), 'check'),
      ...bulkChoice(plans('MarkUnread'), 'circle'),
    ],
    grouping(selection),
    bulkChoice(plans('Archive'), 'archive'),
  ])

const actions = (h: H, choices: ReadonlyArray<SelectionChoice>, menuOpen: boolean) => [
  ...shortcuts.map(({ value, label, glyph }) => {
    const message = choices.find((choice) => choice.value === value)?.message

    return h.button
      .key(value)
      .class(control, 'selection-shortcut')
      .attrs({ type: 'button', 'aria-label': label, title: label })
      .disabled(message === undefined)
      .on('click', () => message)
      .children(icon(h, glyph))
  }),
  choiceMenu(h, {
    key: menuKey,
    open: menuOpen,
    label: 'Selection options',
    look: control,
    content: icon(h, 'more'),
    choices,
    changed: (open) => AppMessage.ChangedGroupMenu({ key: menuKey, open }),
  }),
]

export const selectionBar = (
  h: H,
  workspace: Workspace,
  { selection, plans, menuOpen, busy }: Selected,
) =>
  h.div
    .class('sidebar-heading', 'selection-bar')
    .attrs({ role: 'group', 'aria-label': 'Thread selection' })
    .children(
      h.button
        .class(control)
        .attrs({ type: 'button', 'aria-label': 'Clear selection', title: 'Clear selection' })
        .disabled(busy)
        .on('click', AppMessage.ClearedSelection())
        .children(icon(h, 'close')),
      h.span
        .class('selection-count', 'truncate')
        .attr('role', 'status')
        .children(`${selection.expectedMemberships.length} selected`),
      plans && actions(h, selectionChoices(workspace, selection, plans), menuOpen),
    )
