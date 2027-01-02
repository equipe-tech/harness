import { boardUpdates } from './app-board.ts'
import { AppDef } from './app-definition.ts'
import { caughtUp, roomLogUpdates } from './app-room-log.ts'
import { roomLossUpdates } from './app-room-loss.ts'
import { roomPostUpdates } from './app-room-posts.ts'
import { roomQuestionUpdates } from './app-room-questions.ts'
import { roomPanelUpdates, roomTurnedOff } from './app-rooms.ts'
import { teamPromptUpdates } from './app-team-prompt.ts'
import { teamStopUpdates } from './app-team-stop.ts'

export const roomUpdates = {
  ...roomPanelUpdates,
  ...boardUpdates,
  ...teamStopUpdates,
  ...roomQuestionUpdates,
  ...roomPostUpdates,
  ...roomLogUpdates,
  ...roomLossUpdates,
  ...teamPromptUpdates,
  CaughtUpRoom: AppDef.update('CaughtUpRoom', ($, message) =>
    $.combine(
      ($) => caughtUp($, message),
      ($) => roomTurnedOff($, message),
    ),
  ),
}
