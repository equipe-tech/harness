import { Schema } from 'effect'

import { MeterPercent, Quota } from './provider-quota.ts'

export const RunUsage = Schema.Struct({
  inputTokens: Schema.Natural,
  outputTokens: Schema.Natural,
  cacheReadTokens: Schema.Natural,
  cacheWriteTokens: Schema.Natural,
  tokensPerSecond: Schema.optionalKey(Schema.Natural),
  timeToFirstTokenMs: Schema.optionalKey(Schema.Natural),
})

export const ThreadMeters = Schema.Struct({
  context: Schema.optionalKey(MeterPercent),
  contextSize: Schema.optionalKey(
    Schema.Struct({ tokens: Schema.Natural, window: Schema.Natural }),
  ),
  quota: Schema.optionalKey(Quota),
})
