import { groupLook } from '@harness/contracts/coordination'
import type { ThreadId } from '@harness/contracts/ids'
import { Array as Arr } from 'effect'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'
import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import { counted } from '../count-label.ts'
import { lifecycleChoices } from '../lifecycle-choices.ts'
import { completedGroupIds, groupLifecycle } from '../sidebar-groups.ts'
import type { GroupAction, HeadingMenu } from '../sidebar-groups.ts'
import { attentionQueue } from '../sidebar-order.ts'
import type { projectGroups } from '../sidebar-order.ts'
import { selectableThread } from '../sidebar-selection.ts'
import { threadReadRequest } from '../thread-read.ts'
import { canMarkUnread, isLifecycleHidden } from '../thread-summary.ts'
import { choiceMenu } from './ChoiceMenu.ts'
import type { Choice } from './ChoiceMenu.ts'
import { groupMark } from './GroupMark.ts'
import { roomOpener } from './RoomOpener.ts'
import type { RoomEntry } from './RoomOpener.ts'

type Section = ReturnType<typeof projectGroups>[number]

type GroupActions<M> = {
  readonly room?: RoomEntry<M> | undefined
  readonly toggle: M
  readonly pick: (id: ThreadId) => M
  readonly menu: ((open: boolean, context: boolean) => M) | false
  readonly action: (action: GroupAction, ids: ReadonlyArray<ThreadId>) => M
  readonly completed?: Section['members']
  readonly newChat: boolean
  readonly disabled?: boolean | undefined
}

const control = buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })

type GroupChoice = readonly [value: GroupAction, label: string, glyph: IconName]

const pinAndReadChoices = (rows: Section['members']) => {
  const choices: Array<GroupChoice> = []

  if (rows.some((row) => row.pinnedAt === undefined)) {
    choices.push(['Pin', 'Pin threads', 'pin'])
  }

  if (rows.some((row) => row.pinnedAt !== undefined)) {
    choices.push(['Unpin', 'Unpin threads', 'pin'])
  }

  if (rows.some(threadReadRequest)) {
    choices.push(['MarkRead', 'Mark group as read', 'check'])
  }

  if (rows.some(canMarkUnread)) {
    choices.push(['MarkUnread', 'Mark group as unread', 'circle'])
  }

  return choices
}

const groupChoices = <M>(
  { members, project, groupId }: Section,
  {
    action,
    completed = [],
    newChat,
    room,
    disabled,
  }: Pick<GroupActions<M>, 'action' | 'completed' | 'newChat' | 'disabled' | 'room'>,
) => {
  const rows = members.filter((row) => selectableThread(row) && !isLifecycleHidden(row))
  const ids = rows.map((row) => row.id)

  const finished = completedGroupIds(completed, project, groupId)

  const choice = (value: GroupAction, label: string, glyph: IconName, targets = ids) => ({
    value,
    label,
    icon: glyph,
    message: action(value, targets),
    disabled: disabled === true,
  })

  const choices: Array<Choice<M>> = newChat ? [choice('New', 'New chat in group', 'newChat')] : []

  if (room) {
    choices.push({ value: 'Room', label: room.label, icon: 'thought', message: room.open })
  }

  choices.push(
    choice('CopyReference', 'Copy group reference', 'copy', []),
    choice('Edit', 'Edit group name and icon…', 'pen'),
  )

  if (rows.length > 0) {
    choices.push(
      choice('Select', 'Select all threads', 'circleCheck'),
      choice('Move', 'Move threads…', 'folderPlus'),
    )
  }

  for (const [value, label, glyph] of pinAndReadChoices(rows)) {
    choices.push(choice(value, label, glyph))
  }

  for (const { value, label, icon: glyph } of lifecycleChoices(rows, false)) {
    if (groupLifecycle(value)) {
      choices.push(choice(value, label, glyph))
    }
  }

  if (finished.length > 0) {
    choices.push(
      choice('ArchiveCompleted', `Archive completed (${finished.length})…`, 'archive', finished),
    )
  }

  choices.push(choice('Ungroup', 'Ungroup…', 'remove'))

  return choices
}

const groupIndicator = <M>(
  h: Html.H<M>,
  { name, members }: Section,
  pick: GroupActions<M>['pick'],
) => {
  const queue = attentionQueue(members)
  const running = members.filter((row) => row.status === 'Running')
  const target = queue[0] ?? running[0]

  if (!target) {
    return null
  }

  const status = target.status === 'Done' ? 'Unread' : threadStatusLabel[target.status]
  const label = `Open ${target.title} in ${name} (${status}). Needs attention: ${queue.length}. Running: ${running.length}.`

  return h.button
    .class(`group-status ${control}`)
    .attrs({ type: 'button', 'aria-label': label })
    .on('click', pick(target.id))
    .children(threadStatus(h, target.status))
}

const pinnedCount = (members: Section['members']) =>
  Arr.countBy(members, (row) => row.pinnedAt !== undefined)

const groupCount = <M>(h: Html.H<M>, { count, members }: Section) => {
  const pinned = pinnedCount(members)

  return h.span
    .class('sidebar-count')
    .attr('aria-hidden', 'true')
    .children(
      pinned > 0 && icon(h, 'pin'),
      pinned > 0 && pinned < count ? `${pinned}/${count}` : String(count),
    )
}

const groupNewChat = <M>(h: Html.H<M>, name: string, disabled: boolean, start: M) =>
  h.button
    .class(`group-new-chat ${control}`)
    .attrs({
      type: 'button',
      'aria-label': `New chat in ${name}`,
      ...describedHint(disabled ? 'Waiting for the connection' : 'New chat in group'),
    })
    .disabled(disabled)
    .on('click', start)
    .children(icon(h, 'newChat'))

const groupToggle = <M>(h: Html.H<M>, section: Section, toggle: M) => {
  const { name, project, groupId, members, count, collapsed } = section
  const group = members[0]?.group
  const look = group ? groupLook(group) : null
  const pinned = pinnedCount(members)
  const pins = pinned === 0 ? '' : `, ${pinned} pinned${collapsed ? '' : ' above'}`
  const label = `${name}, ${counted(count, 'thread')}${pins}`

  return h.button
    .class('project-row')
    .attrs({
      type: 'button',
      'aria-expanded': `${!collapsed}`,
      'aria-label': label,
      title: label,
      'data-drop-project': project,
      'data-drop-group': groupId ?? undefined,
    })
    .on('click', toggle)
    .children(
      icon(h, collapsed ? 'chevronRight' : 'chevronDown'),
      look && groupMark(h, look),
      h.span.class('truncate').children(name),
    )
}

export const groupHeading = <M>(
  h: Html.H<M>,
  section: Section,
  menu: HeadingMenu | null,
  actions: GroupActions<M>,
) => {
  const open = menu !== null

  const wrap = (children: View.Children<M, never>) =>
    h.div.class('thread-group-entry').children(children)

  const area = h.div.class('thread-group-heading').attr('data-menu-open', open ? '' : undefined)

  const content = (options: View.Content<M, never> | null) => [
    groupToggle(h, section, actions.toggle),
    actions.room?.on && roomOpener(h, actions.room, section.name),
    h.span
      .class('group-indicator')
      .children(
        groupIndicator(h, section, actions.pick),
        actions.newChat &&
          groupNewChat(h, section.name, actions.disabled === true, actions.action('New', [])),
      ),
    h.span.class('group-trailing').children(groupCount(h, section), options),
  ]

  if (actions.menu === false) {
    return wrap([area.children(content(null))])
  }

  return choiceMenu(h, {
    key: `group-options-${section.key}`,
    open,
    label: `Group options for ${section.name}`,
    look: `group-options ${control}`,
    content: icon(h, 'more'),
    choices: groupChoices(section, actions),
    changed: actions.menu,
    context: menu?.context === true,
    owner: { wrap, area, content },
  })
}
