import type { RoomPage } from '@harness/contracts/room'

import { closedTrigger } from './composer-trigger.ts'
import { emptyMessage } from './message-draft.ts'
import type { RoomDraft } from './room-panel.ts'

export const blankRoomDraft: RoomDraft = {
  message: emptyMessage,
  trigger: closedTrigger,
  outgoing: null,
}

export const provesMissing = (_page: RoomPage, _since: number): boolean => false
