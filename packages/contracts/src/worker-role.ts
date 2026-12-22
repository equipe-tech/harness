import { Schema } from 'effect'

export const WorkerRole = Schema.Struct({
  name: Schema.NonEmptyString,
  readOnly: Schema.Boolean,
  instructions: Schema.optionalKey(Schema.NonEmptyString),
})

export type WorkerRole = typeof WorkerRole.Type
