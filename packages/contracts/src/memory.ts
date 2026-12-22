import { Schema } from 'effect'

import { ThreadId } from './ids.ts'
import { ThreadSequence } from './thread-event.ts'

export const MemoryScope = Schema.NullOr(Schema.NonEmptyString)

export type MemoryScope = typeof MemoryScope.Type

export const MemoryPolicy = Schema.Struct({
  enabled: Schema.Boolean,
  history: Schema.Literals(['Private', 'User', 'All']),
  workers: Schema.Boolean,
})

export type MemoryPolicy = typeof MemoryPolicy.Type

export const privateMemory: MemoryPolicy = { enabled: true, history: 'Private', workers: false }

export const MemorySource = Schema.Struct({
  thread: ThreadId,
  sequence: ThreadSequence,
  revision: Schema.Natural,
})

export type MemorySource = typeof MemorySource.Type

export const memoryTopicLimit = 80
export const memoryTextLimit = 1200
export const memoryEntryLimit = 64

const field = (limit: number) =>
  Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.isMaxLength(limit))

export const MemoryNote = Schema.Struct({
  kind: Schema.Literals(['Preference', 'Decision']),
  topic: field(memoryTopicLimit),
  text: field(memoryTextLimit),
  source: Schema.NullOr(MemorySource),
})

export type MemoryNote = typeof MemoryNote.Type

export const MemoryEntry = Schema.Struct({
  ...MemoryNote.fields,
  id: Schema.NonEmptyString,
  updatedAt: Schema.Natural,
  available: Schema.Boolean,
})

export type MemoryEntry = typeof MemoryEntry.Type

export const MemoryView = Schema.Struct({
  project: MemoryScope,
  version: Schema.NonEmptyString,
  policy: MemoryPolicy,
  entries: Schema.Array(MemoryEntry),
})

export type MemoryView = typeof MemoryView.Type

export const MemoryReceipt = Schema.Struct({
  ...MemoryView.fields,
  savedId: Schema.NullOr(Schema.NonEmptyString),
})

export type MemoryReceipt = typeof MemoryReceipt.Type

export const MemoryChange = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal('Configure'), policy: MemoryPolicy }),
  Schema.Struct({
    _tag: Schema.Literal('Save'),
    id: Schema.NullOr(Schema.NonEmptyString),
    note: MemoryNote,
  }),
  Schema.Struct({ _tag: Schema.Literal('Forget'), id: Schema.NonEmptyString }),
  Schema.Struct({ _tag: Schema.Literal('Clear') }),
])

export type MemoryChange = typeof MemoryChange.Type

export const MemoryUpdate = Schema.Struct({
  project: MemoryScope,
  version: Schema.NonEmptyString,
  change: MemoryChange,
})

export type MemoryUpdate = typeof MemoryUpdate.Type

export const SourceQuery = Schema.Struct({
  project: Schema.NonEmptyString,
  thread: ThreadId,
  before: Schema.optionalKey(ThreadSequence),
  sequence: Schema.optionalKey(ThreadSequence),
})

export type SourceQuery = typeof SourceQuery.Type

const Evidence = Schema.Struct({
  source: MemorySource,
  label: Schema.NonEmptyString,
  excerpt: Schema.String,
})

export const MemoryEvidence = Schema.Struct({
  events: Schema.Array(Evidence),
  before: Schema.optionalKey(ThreadSequence),
})

export type MemoryEvidence = typeof MemoryEvidence.Type

export class MemoryError extends Schema.TaggedError<MemoryError>()('MemoryError', {
  reason: Schema.Literals([
    'Unavailable',
    'Changed',
    'Duplicate',
    'Limit',
    'Invalid',
    'MissingSource',
  ]),
}) {}
