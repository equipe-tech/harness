import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { ThreadId } from './ids.ts'
import { ThreadSequence } from './thread-event.ts'
import { WorkspaceError } from './workspace-error.ts'

const queryLimit = 200

export const MessageSearch = Schema.Struct({
  query: Schema.String.check(
    Schema.isTrimmed(),
    Schema.isMinLength(2),
    Schema.isMaxLength(queryLimit),
  ),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
})

export type MessageSearch = typeof MessageSearch.Type

const MessageSource = Schema.Literals(['User', 'Assistant'])

export type MessageSource = typeof MessageSource.Type

export const MessageMatch = Schema.Struct({
  thread: ThreadId,
  sequence: ThreadSequence,
  source: MessageSource,
  snippet: Schema.String.check(Schema.isMaxLength(240)),
  sentAt: Schema.NullOr(Schema.Number),
  quality: Schema.Finite,
  hits: Schema.Int,
})

export type MessageMatch = typeof MessageMatch.Type

export const SearchMessages = Rpc.make('SearchMessages', {
  payload: MessageSearch,
  success: Schema.Array(MessageMatch),
  error: WorkspaceError,
})

export const searchedText = (query: string) =>
  query
    .trim()
    .slice(0, queryLimit)
    .toWellFormed()
    .replace(/\uFFFD$/u, '')
    .trim()
