import { Schema } from 'effect'

import { Checkout } from './checkout.ts'
import { ThreadId } from './ids.ts'

export const MentionScope = Schema.TaggedUnion({
  Thread: { id: ThreadId },
  NewChat: { project: Schema.NonEmptyString, checkout: Checkout },
})

export type MentionScope = typeof MentionScope.Type

export const fileQueryLength = 256

export const SearchFiles = Schema.Struct({
  scope: MentionScope,
  query: Schema.String.check(Schema.isMaxLength(fileQueryLength)),
})

export type SearchFiles = typeof SearchFiles.Type
