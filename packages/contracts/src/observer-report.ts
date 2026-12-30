import { Schema } from 'effect'

import { ThreadId } from './ids.ts'
import { UsageCost, UsageTokens } from './usage-report.ts'

export const ObserverOutcome = Schema.Literals([
  'Suggested',
  'Nothing',
  'Rejected',
  'Failed',
  'Busy',
  'Limited',
  'TooLong',
  'Unavailable',
])

export type ObserverOutcome = typeof ObserverOutcome.Type

export const SuggestionReview = Schema.Literals(['Approved', 'Edited', 'Dismissed', 'Unanswered'])

export type SuggestionReview = typeof SuggestionReview.Type

export const ObserverSpend = Schema.Struct({
  responses: Schema.Natural,
  tokens: UsageTokens,
  cost: Schema.optionalKey(UsageCost),
  partialCost: Schema.optionalKey(Schema.Literal(true)),
})

export type ObserverSpend = typeof ObserverSpend.Type

export const ObserverRequest = Schema.Struct({ thread: Schema.NullOr(ThreadId) })

export type ObserverRequest = typeof ObserverRequest.Type

export const ObserverReport = Schema.Struct({
  since: Schema.NullOr(Schema.Natural),
  outcomes: Schema.Array(Schema.Struct({ outcome: ObserverOutcome, count: Schema.Natural })),
  reviews: Schema.Array(Schema.Struct({ review: SuggestionReview, count: Schema.Natural })),
  unmeasured: Schema.Natural,
  observer: ObserverSpend,
  guidance: ObserverSpend,
  total: ObserverSpend,
  indexing: Schema.optionalKey(Schema.Literal(true)),
})

export type ObserverReport = typeof ObserverReport.Type
