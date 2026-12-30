import { AppDef } from './app-definition.ts'
import { roomLogUpdates } from './app-room-log.ts'
import { roomLossUpdates } from './app-room-loss.ts'
import { roomPostUpdates } from './app-room-posts.ts'
import { roomQuestionUpdates } from './app-room-questions.ts'
import { roomPanelUpdates, roomTurnedOff } from './app-rooms.ts'

export const roomUpdates = {
  ...roomPanelUpdates,
  ...roomQuestionUpdates,
  ...roomPostUpdates,
  ...roomLogUpdates,
  ...roomLossUpdates,
  CaughtUpRoom: AppDef.update('CaughtUpRoom', ($, message) =>
    $.combine(
      ($) => roomPostUpdates.CaughtUpRoom($, message),
      ($) => roomTurnedOff($, message),
    ),
  ),
}
