import type { RoomSummary } from '@harness/contracts/room'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Function } from 'effect'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'

import type { AppModel } from '../../app-state.ts'
import { isRemote } from '../environments.ts'
import { isRoomMember } from '../room-members.ts'
import { roomKey } from '../room-panel.ts'

export const RoomOpener = Html.ref('RoomOpener', 'button')

const roomsByKey = Function.memoize(
  (rooms: ReadonlyArray<RoomSummary>) => new Set(rooms.map(roomKey)),
)

export const roomEntry = (rooms: Workspace['rooms'], target: RoomSummary) => {
  if (!rooms) {
    return undefined
  }

  const key = roomKey(target)
  const on = roomsByKey(rooms).has(key)

  return { key, target, on, label: on ? 'Open room' : 'Turn on room…' }
}

export const memberRoom = (
  rooms: Workspace['rooms'],
  thread: ThreadSummary | undefined,
  state: AppModel,
) => {
  if (!rooms || !thread?.group) {
    return undefined
  }

  const target = { project: thread.project, group: thread.group.id }
  const entry = roomEntry(rooms, target)

  return isRoomMember(thread, target, state.archives[thread.id]) && (entry?.on || !isRemote(state))
    ? entry
    : undefined
}

export type RoomEntry<M> = {
  readonly on: boolean
  readonly label: string
  readonly open: M
  readonly origin: boolean
}

export const roomOpener = <M>(h: Html.H<M>, entry: RoomEntry<M>, group?: string) => {
  const button = entry.origin ? h.button.ref(RoomOpener) : h.button

  return button
    .class(buttonClass({ variant: 'ghost', size: group ? 'xs' : 'sm', iconOnly: true }))
    .attrs({ type: 'button', ...namedHint(group ? `Open room for ${group}` : entry.label) })
    .on('click', entry.open)
    .children(icon(h, 'thought'))
}
