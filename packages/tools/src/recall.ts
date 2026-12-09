import { recallEvents, recallToolName } from '@harness/agent-loop/thread-recall'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { defineTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import { Effect, Schema } from 'effect'

const recallArguments = Schema.Struct({
  query: Schema.optionalKey(
    Schema.NonEmptyString.check(Schema.isMaxLength(500)).annotate({
      description: 'Keywords to search in the events of this thread.',
    }),
  ),
  sequence: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
      description: 'Sequence of one event, from a compacted history or a search result.',
    }),
  ),
  page: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
      description: 'Page of search results, starting at 1.',
    }),
  ),
  offset: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: 'First character to read from the event.',
    }),
  ),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(8000)).annotate({
      description: 'Maximum number of characters to read. The default is 4000.',
    }),
  ),
})

export const makeRecall = Effect.map(ThreadStore, (store) =>
  defineTool({
    name: recallToolName,
    description:
      'Read stored events of this thread, including events that a compaction removed from the context. Pass query to search by keyword. Pass sequence to read one event, with offset and limit for long text. A compacted history shows the sequence of each excerpt in brackets.',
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
