import { Schema } from 'effect'

export const ThreadSettings = Schema.Struct({
  model: Schema.NonEmptyString,
  thinking: Schema.NonEmptyString,
  speed: Schema.NonEmptyString,
})

export type ThreadSettings = typeof ThreadSettings.Type
