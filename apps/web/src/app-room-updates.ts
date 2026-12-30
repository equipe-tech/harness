import { roomLogUpdates } from './app-room-log.ts'
import { roomLossUpdates } from './app-room-loss.ts'
import { roomPostUpdates } from './app-room-posts.ts'
import { roomQuestionUpdates } from './app-room-questions.ts'
import { roomPanelUpdates } from './app-rooms.ts'

export const roomUpdates = {
  ...roomPanelUpdates,
  ...roomQuestionUpdates,
  ...roomPostUpdates,
  ...roomLogUpdates,
  ...roomLossUpdates,
}
