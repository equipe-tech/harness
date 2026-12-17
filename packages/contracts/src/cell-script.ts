import { Schema } from 'effect'

export const cellImageByteLimit = 2 * 1024 * 1024

export const CheckpointDigest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))

export const ScriptCall = Schema.Struct({
  line: Schema.Int.check(Schema.isGreaterThan(0)),
  name: Schema.NonEmptyString,
  arguments: Schema.Json,
})
