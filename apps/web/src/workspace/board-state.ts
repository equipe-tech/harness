import { ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Schema } from 'effect'

const picked = {
  id: ThreadId,
  toolCallId: ToolCallId,
  question: Schema.Natural,
  label: Schema.String,
}

export const BoardPick = Schema.Struct({ ...picked, serial: Schema.Natural })

export const boardMessages = {
  OpenedBoard: {},
  PickedBoardOption: picked,
}

export const boardFields = { boardPick: Schema.NullOr(BoardPick) }

export const initialBoard = { boardPick: null }
