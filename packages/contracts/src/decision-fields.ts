import { Schema } from 'effect'

export const decisionNumber = Schema.Int.check(Schema.isGreaterThan(0))

export const decisionPhrase = Schema.NonEmptyString.check(
  Schema.isTrimmed(),
  Schema.isMaxLength(320),
)
