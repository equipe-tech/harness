import { Schema } from 'effect'

export const threadTitleLimit = 120

export const ThreadTitle = Schema.NonEmptyString.check(
  Schema.isTrimmed(),
  Schema.isMaxLength(threadTitleLimit),
  Schema.isPattern(/^[^\r\n]*$/u),
)

export const ThreadLocation = Schema.Struct({
  path: Schema.NonEmptyString,
  branch: Schema.NullOr(Schema.NonEmptyString),
})

export type ThreadLocation = typeof ThreadLocation.Type
