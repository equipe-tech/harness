import { recallEvents, recallToolName } from '@harness/agent-loop/thread-recall'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { defineTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import { Effect, Schema } from 'effect'

const sequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

const recallArguments = Schema.Struct({
  query: Schema.optionalKey(
    Schema.NonEmptyString.check(Schema.isMaxLength(500)).annotate({
      description: 'Keywords to search in the events of this thread.',
    }),
  ),
  sequence: Schema.optionalKey(
    sequence.annotate({
      description: 'Event number from a compacted history or a search result.',
    }),
  ),
  through: Schema.optionalKey(
    sequence.annotate({
      description:
        'Last sequence to include. JSON.parse the returned string for {events: [{sequence, label, text}], next?}. Skip events without text. While next is present, use JSON.parse(await tools.recall(next)).',
    }),
  ),
  page: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
      description: 'Page of search results, starting at 1.',
    }),
  ),
  offset: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: 'First character to read from the starting event, counting from 0.',
    }),
  ),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(8000)).annotate({
      description: 'Maximum text characters across all events, up to 8000. The default is 4000.',
    }),
  ),
})

export const makeRecall = Effect.map(ThreadStore, (store) =>
  defineTool({
    name: recallToolName,
    description:
      'Read this thread before or after compaction. Search by query and page, read one sequence, or read a range from sequence through the last event you need. Use offset and limit for long text. Brackets in the summary identify source events.',
    inputSchema: recallArguments,
    outputSchema: Schema.String,
    lockMode: 'none',
    run: (request, { threadId }) =>
      store.read(threadId).pipe(
        Effect.mapError(() => new ToolFailure({ message: 'Could not read the thread events.' })),
        Effect.flatMap((events) => Effect.fromResult(recallEvents(events, request))),
      ),
  }),
)
