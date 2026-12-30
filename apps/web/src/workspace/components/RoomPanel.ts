import { Html } from 'effect/ui/html'

import type { RoomPart, RoomView } from '../../app-room-view.ts'
import type { H } from '../../app-sheet.ts'
import { roomComposer } from './RoomComposer.ts'
import { roomLog } from './RoomLog.ts'
import { roomGlance, roomMemberList } from './RoomMembers.ts'
import { roomQuestions } from './RoomQuestions.ts'

export const RoomHeading = Html.ref('RoomHeading', 'h2')

export const roomPanel = (h: H, view: RoomView): RoomPart => {
  const parts = [
    roomGlance(h, view),
    roomQuestions(h, view),
    roomMemberList(h, view),
    roomLog(h, view),
    roomComposer(h, view),
  ]

  return parts.every((part) => part === undefined) ? undefined : h.aside.children(...parts)
}
