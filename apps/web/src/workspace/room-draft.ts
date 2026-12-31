import type { ThreadId } from '@harness/contracts/ids'
import { roomLimits, roomTextLength } from '@harness/contracts/room'
import type { RoomPage, RoomPostId } from '@harness/contracts/room'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import type { RoomQueries } from '../app-room-queries.ts'
import { slicedChips } from './chip-text.ts'
import { closedTrigger, nextTrigger } from './composer-trigger.ts'
import type { Caret } from './composer-trigger.ts'
import { withoutTargets } from './demoted-chips.ts'
import { emptyMessage, sameMessage } from './message-draft.ts'
import type { MessageDraft } from './message-draft.ts'
import { listensToRoom } from './room-members.ts'
import type { RoomDraft } from './room-panel.ts'
import { isReconnecting } from './workspace-connection.ts'

export const blankRoomDraft: RoomDraft = {
  message: emptyMessage,
  trigger: closedTrigger,
  cut: false,
  outgoing: null,
}

export const provesMissing = (page: RoomPage, since: number): boolean =>
  !page.hasOlder || (page.total >= since && (page.posts[0]?.sequence ?? Infinity) <= since + 1)

const visible = ({ workspace, room }: RoomQueries) =>
  AsyncResult.isSuccess(workspace) &&
  workspace.value.rooms !== undefined &&
  !workspace.value.preview &&
  !(AsyncResult.isSuccess(room) && room.value._tag === 'Off')

export const roomAccess = (queries: RoomQueries) => {
  const { workspace, room } = queries
  const held = AsyncResult.isSuccess(room) ? room.value : undefined
  const opened = held?._tag === 'Opened' ? held : undefined
  const reconnecting = isReconnecting(workspace) || held?.reconnecting === true
  const readOnly = opened?.settings.collaboration === false

  return {
    visible: visible(queries),
    readOnly,
    reconnecting,
    live: readOnly || reconnecting ? undefined : opened,
  }
}

export const roomMarks = ({ mentions }: MessageDraft) =>
  mentions.flatMap(({ start, end, target }) =>
    target._tag === 'Thread' ? [{ start, end, target }] : [],
  )

export const roomRecipients = (message: MessageDraft) => {
  const recipients = new Map<ThreadId, string>()

  for (const { start, end, target } of roomMarks(message)) {
    recipients.set(target.thread, message.text.slice(start + 1, end))
  }

  return recipients
}

const destination = (names: ReadonlyArray<string>, members: ReadonlyArray<ThreadSummary>) => {
  if (names.length === 0) {
    return members.some(listensToRoom)
      ? 'No mention. Only listening members may start.'
      : 'No mention, so nobody starts'
  }

  return names.length > 2 ? `Sends to ${names.length} members` : `Sends to ${names.join(' and ')}`
}

const warning = (count: number, size: number, missing: ReadonlyArray<string>) => {
  if (count > roomLimits.characters) {
    return 'Shorten the post to 2,000 characters.'
  }

  if (size > roomLimits.mentions) {
    return 'Mention up to 8 members.'
  }

  if (missing.length > 0) {
    return missing.length === 1
      ? `${missing[0]} left the group. Remove the mention to post.`
      : `${missing.join(', ')} left the group. Remove their mentions to post.`
  }

  return undefined
}

export const roomDraftCheck = (message: MessageDraft, members: ReadonlyArray<ThreadSummary>) => {
  const count = roomTextLength(message.text)
  const recipients = roomRecipients(message)
  const missing: Array<string> = []

  const names = Array.from(recipients, ([id, name]) => {
    const member = members.find((thread) => thread.id === id)

    if (!member) {
      missing.push(name)
    }

    return member?.title ?? name
  })

  const alert = warning(count, recipients.size, missing)

  return {
    count,
    alert,
    reach: destination(names, members),
    valid: !alert && message.text.trim() !== '',
  }
}

export const roomTrigger = (draft: RoomDraft, caret: Caret, edited?: MessageDraft) => {
  const trigger = nextTrigger(
    draft.trigger,
    edited ?? draft.message,
    caret,
    edited ? draft.message : 'Move',
  )

  return trigger._tag === 'Open' && trigger.character !== '@' ? closedTrigger : trigger
}

type Edit = {
  readonly base: RoomPostId | null
  readonly message: MessageDraft
  readonly caret: Caret
}

export const rebaseRoomEdit = (outgoing: RoomDraft['outgoing'], { base, message, caret }: Edit) => {
  if (!outgoing || outgoing.request.post === base) {
    return { message, caret }
  }

  const offset = outgoing.message.text.length
  const prefix = slicedChips(message, { start: 0, end: offset })

  if (
    !sameMessage(outgoing.message, prefix) ||
    message.mentions.some(({ start, end }) => start < offset && end > offset)
  ) {
    return undefined
  }

  return {
    message: slicedChips(message, { start: offset, end: message.text.length }),
    caret: caret && {
      start: Math.max(0, caret.start - offset),
      end: Math.max(0, caret.end - offset),
    },
  }
}

export const roomEdit = (
  draft: RoomDraft,
  edit: MessageDraft,
  members: ReadonlyArray<ThreadSummary>,
) => {
  const kept = roomRecipients(draft.message)

  return withoutTargets(
    edit,
    (target) =>
      target._tag !== 'Thread' ||
      (!kept.has(target.thread) &&
        !members.some(({ id, starting }) => id === target.thread && !starting)),
  )
}

export const reopenedMessage = (previous: MessageDraft, next: MessageDraft): MessageDraft => {
  if (next.text === '') {
    return previous
  }

  const offset = previous.text.length + 1

  return {
    text: previous.text + '\n' + next.text,
    mentions: [
      ...previous.mentions,
      ...next.mentions.map(({ start, end, target }) => ({
        start: start + offset,
        end: end + offset,
        target,
      })),
    ],
  }
}
