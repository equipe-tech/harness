import { BoardReview } from '@harness/contracts/board'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Option, Schema } from 'effect'

import { hash } from './tool-output.ts'

export const reviewBoardName = 'review_board'

export const decodeReview = Schema.decodeUnknownOption(BoardReview, { onExcessProperty: 'error' })

export const reviewProof = (decision: BoardReview) => ({ digest: hash(JSON.stringify(decision)) })

const decodeProof = Schema.decodeUnknownOption(
  Schema.Struct({ digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)) }),
)

const reviewArguments = (input: Schema.Json, mode: 'Read' | 'Write') => {
  const proof = mode === 'Write' ? Option.map(decodeReview(input), reviewProof) : decodeProof(input)

  return Option.getOrElse(proof, () => ({}))
}

export const reviewHistory = (event: ThreadEventData, mode: 'Read' | 'Write'): ThreadEventData => {
  if (
    event._tag === 'ItemCompleted' &&
    event.item._tag === 'ToolCall' &&
    event.item.name === reviewBoardName
  ) {
    const { item } = event

    return { ...event, item: { ...item, arguments: reviewArguments(item.arguments, mode) } }
  }

  if (event._tag === 'ToolCallStarted' && event.nested?.name === reviewBoardName) {
    return { ...event, nested: { ...event.nested, arguments: {} } }
  }

  return event
}
