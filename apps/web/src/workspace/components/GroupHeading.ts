import { groupLook } from '@harness/contracts/coordination'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Array as Arr } from 'effect'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'
import { threadStatus } from '#components/ThreadStatus'

import { reasonLabel } from '../channel-attention.ts'
import { counted } from '../count-label.ts'
import { lifecycleChoices } from '../lifecycle-choices.ts'
import type { ChannelNeed } from '../sidebar-channels.ts'
import { completedGroupIds, groupLifecycle } from '../sidebar-groups.ts'
import type { GroupAction, HeadingMenu } from '../sidebar-groups.ts'
import { attentionQueue } from '../sidebar-order.ts'
import type { projectGroups } from '../sidebar-order.ts'
import { selectableThread } from '../sidebar-selection.ts'
import { threadReadRequest } from '../thread-read.ts'
import { canMarkUnread, isLifecycleHidden, threadLabel } from '../thread-summary.ts'
import { choiceMenu } from './ChoiceMenu.ts'
import type { Choice } from './ChoiceMenu.ts'
import { groupMark } from './GroupMark.ts'
import { RoomOpener, roomOpener } from './RoomOpener.ts'
import type { RoomEntry } from './RoomOpener.ts'

type Section = ReturnType<typeof projectGroups>[number]

type GroupActions<M> = {
  readonly room?: RoomEntry<M> | undefined
  readonly channel?: { readonly need: ChannelNeed | undefined } | undefined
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
      choice('ArchiveCompleted', `Archive completed (${finished.length})`, 'archive', finished),
    )
  }

  choices.push(choice('Ungroup', 'Ungroup…', 'remove'))

  return choices
}

type IndicatorActions<M> = Pick<GroupActions<M>, 'pick' | 'room' | 'channel'>

const channelTarget = <M>(
  h: Html.H<M>,
  { name, collapsed }: Section,
  { thread, reason }: ChannelNeed,
  { pick, room }: IndicatorActions<M>,
) => {
  const status = 'Waiting' as const
  const label = reasonLabel[reason]

  if (thread) {
    return {
      button: h.button.on('click', pick(thread.id)),
      label: `Open ${thread.title} in ${name} (${label})`,
      status,
    }
  }

  if (!room) {
    return undefined
  }

  const button = room.origin && collapsed ? h.button.ref(RoomOpener) : h.button

  return {
    button: button.on('click', room.open),
    label: `Open room for ${name} (${label})`,
    status,
  }
}

const memberTarget = <M>(
  h: Html.H<M>,
  { name }: Section,
  member: ThreadSummary,
  { pick }: IndicatorActions<M>,
) => {
  const { id, title, status } = member
  const label = status === 'Done' ? 'Unread' : threadLabel(member)

  return {
    button: h.button.on('click', pick(id)),
    label: `Open ${title} in ${name} (${label})`,
    status,
  }
}

const needsUser = (member: ThreadSummary | undefined) =>
  member?.status === 'Waiting' || member?.status === 'Failed'

const attentionCount = (queue: ReadonlyArray<ThreadSummary>, need: ChannelNeed | undefined) =>
  need && !queue.some(({ id }) => id === need.thread?.id) ? queue.length + 1 : queue.length

const groupIndicator = <M>(h: Html.H<M>, section: Section, actions: IndicatorActions<M>) => {
  const queue = attentionQueue(section.members)
  const running = section.members.filter((row) => row.status === 'Running')
  const member = queue[0] ?? running[0]
  const need = actions.channel?.need

  const target =
    (need && !needsUser(member) && channelTarget(h, section, need, actions)) ||
    (member && memberTarget(h, section, member, actions))

  if (!target) {
    return null
  }

  return target.button
    .class(`group-status ${control}`)
    .attrs({
      type: 'button',
      'aria-label': `${target.label}. Needs attention: ${attentionCount(queue, need)}. Running: ${running.length}.`,
    })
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
  const { name, project, groupId, group, members, count, collapsed } = section
  const look = group ? groupLook(group) : null
  const pinned = pinnedCount(members)
  const pins = pinned === 0 ? '' : `, ${pinned} pinned${collapsed ? '' : ' above'}`
  const label = count === 0 ? name : `${name}, ${counted(count, 'thread')}${pins}`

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
    actions.room?.on && !actions.channel && roomOpener(h, actions.room, section.name),
    h.span
      .class('group-indicator')
      .children(
        groupIndicator(h, section, actions),
        actions.newChat &&
          groupNewChat(h, section.name, actions.disabled === true, actions.action('New', [])),
      ),
    h.span.class('group-trailing').children(section.count > 0 && groupCount(h, section), options),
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
