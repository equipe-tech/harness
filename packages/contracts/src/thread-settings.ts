import { Schema } from 'effect'

import { ThreadId } from './ids.ts'

export const ThreadSettings = Schema.Struct({
  model: Schema.NonEmptyString,
  thinking: Schema.NonEmptyString,
  speed: Schema.NonEmptyString,
})

export type ThreadSettings = typeof ThreadSettings.Type

export class ThreadSettingsError extends Schema.TaggedError<ThreadSettingsError>()(
  'ThreadSettingsError',
  {
    reason: Schema.Literals([
      'OpenRun',
      'InvalidModel',
      'InvalidThinking',
      'InvalidSpeed',
      'InvalidAccount',
    ]),
  },
) {}

export const UpdateThreadSettings = Schema.Struct({
  id: ThreadId,
  model: Schema.optionalKey(Schema.String),
  thinking: Schema.optionalKey(Schema.String),
  speed: Schema.optionalKey(Schema.String),
  account: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)),
})

export type UpdateThreadSettings = typeof UpdateThreadSettings.Type
