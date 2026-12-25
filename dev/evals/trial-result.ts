import { Schema } from 'effect'

export const TrialResult = Schema.Struct({
  name: Schema.String,
  checks: Schema.Record(Schema.String, Schema.Boolean),
  seconds: Schema.Finite,
  responses: Schema.Finite,
  outputTokens: Schema.Finite,
  calls: Schema.Finite,
  quota: Schema.Array(
    Schema.Struct({ window: Schema.String, used: Schema.Finite, resetsAt: Schema.Finite }),
  ),
  error: Schema.optionalKey(Schema.String),
})

export type TrialResult = typeof TrialResult.Type
