import { Schema } from 'effect'

import { Checkout } from './checkout.ts'
import { ThreadId } from './ids.ts'

export const MentionScope = Schema.TaggedUnion({
  Thread: { id: ThreadId },
  NewChat: { project: Schema.NonEmptyString, checkout: Checkout },
})

export type MentionScope = typeof MentionScope.Type

export const SearchFiles = Schema.Struct({
  scope: MentionScope,
  query: Schema.String.check(Schema.isMaxLength(256)),
})

export type SearchFiles = typeof SearchFiles.Type
