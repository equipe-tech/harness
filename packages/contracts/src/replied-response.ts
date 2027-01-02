import { Schema } from 'effect'

import { AssistantCitation } from './assistant-citation.ts'

export const responseOpeningLength = 300

export const RepliedResponse = AssistantCitation.check(
  Schema.makeFilter(
    ({ text, comment }) => text.length <= responseOpeningLength && comment === undefined,
  ),
)

export type RepliedResponse = typeof RepliedResponse.Type
