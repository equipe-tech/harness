import { Html } from 'effect/ui/html'

import type { RoomPart, RoomView } from '../../app-room-view.ts'
import type { H } from '../../app-sheet.ts'

export const roomQuestions = (_h: H, _view: RoomView): RoomPart => undefined

export const RoomQuestionRow = Html.ref('RoomQuestionRow', 'button')
