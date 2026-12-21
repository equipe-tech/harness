import { memoryReference, rankedMemory } from '@harness/agent-loop/context-memory'
import type { MemoryReader } from '@harness/agent-loop/context-memory'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ThreadId } from '@harness/contracts/ids'
import { MemoryNote } from '@harness/contracts/memory'
import { Effect, Schema } from 'effect'

import { keywords } from './session-recall.ts'

const pageSize = 5

export const SavedNotes = Schema.Struct({
  kind: Schema.optionalKey(MemoryNote.fields.kind),
  query: Schema.optionalKey(keywords),
  page: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
}).annotate({
  description:
    'Look up user-saved preferences and project decisions by topic or keyword. Verify conflicts with the current request. Follow next for more.',
})

export const recallMemory = Effect.fnUntraced(function* (
  reader: MemoryReader['Service'] | undefined,
  caller: ThreadId,
  request: typeof SavedNotes.Type,
) {
  const memory = reader ? yield* reader(caller) : undefined

  if (!memory) {
    return yield* new ToolFailure({ message: 'Saved memory is unavailable for this request.' })
  }

  const { page = 1, query, kind } = request
  const notes = rankedMemory(memory, query, kind)
  const end = page * pageSize

  return JSON.stringify({
    notes: notes.slice(end - pageSize, end).map(memoryReference),
    ...(notes.length > end && { next: { memory: { ...request, page: page + 1 } } }),
  })
})
