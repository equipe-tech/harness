import {
  recallEvents,
  recallSequence,
  recallToolName,
  readReferencedInput,
} from '@harness/agent-loop/thread-recall'
import type { LogBounds } from '@harness/agent-loop/thread-store'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { compileTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import { ThreadId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { threadReferenceId } from '@harness/contracts/mention'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Context, Effect, Option, Schema } from 'effect'

export class ThreadReferences extends Context.Service<
  ThreadReferences,
  (
    caller: ThreadId,
    run: RunId,
    source: ThreadId,
    bounds: LogBounds,
  ) => Effect.Effect<ReadonlyArray<ThreadEvent>, ToolFailure>
>()('@harness/tools/ThreadReferences') {}

const sequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const keywords = Schema.NonEmptyString.check(Schema.isMaxLength(500))

const recallArguments = Schema.Struct({
  log: Schema.optionalKey(
    Schema.Struct({
      thread: Schema.optionalKey(
        Schema.StringFromUriComponent.pipe(Schema.decodeTo(ThreadId)).annotate({
          description:
            'ID from an explicit [[thread:ID]] in this request. Read only that thread’s accepted user messages and answers in this project.',
        }),
      ),
      search: Schema.optionalKey(
        keywords.annotate({
          description:
            'Rank by any of 1 to 16 whole words using SQLite FTS5. Case and Latin accents are ignored.',
        }),
      ),
      source: Schema.optionalKey(Schema.Literals(['user', 'assistant', 'tool'])),
      from: Schema.optionalKey(sequence),
      through: Schema.optionalKey(sequence),
      limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))),
    }).annotate({
      description:
        'Returns counts, excerpts and more. Defaults to the 5 newest results. Filter by source and inclusive sequence bounds. For full text use sequence, keeping only log.thread for another thread.',
    }),
  ),
  topic: Schema.optionalKey(
    keywords.annotate({
      description:
        'One exact word or phrase. Includes up to two following user messages as context and matching tool results. Use sequence for full text, pass next for omitted events, or set limit for full pages.',
    }),
  ),
  query: Schema.optionalKey(
    keywords.annotate({
      description: 'Rank snippets by keyword matches. Use page alone to paginate this search.',
    }),
  ),
  userQuery: Schema.optionalKey(
    keywords.annotate({
      description:
        'Read accepted user messages and answers matching any keyword in chronological order. Use a distinctive term. Follow next to include later corrections. Returns the same JSON as a range.',
    }),
  ),
  includeFollowing: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        'With userQuery, include the next user message or answer after each match. Check whether it corrects that match or starts a different topic.',
    }),
  ),
  asOf: Schema.optionalKey(
    sequence.annotate({
      description: 'History boundary for ranges and userQuery. Preserve this value from next.',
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

const canCombine = ({
  log,
  sequence,
  offset: _offset,
  limit: _limit,
  ...rest
}: typeof recallArguments.Type) =>
  log?.thread !== undefined &&
  Object.keys(log).length === 1 &&
  sequence !== undefined &&
  Object.keys(rest).length === 0

const recallTool = compileTool({
  name: recallToolName,
  scriptInputKey: 'topic',
  description:
    'Recall this thread. Pass a topic string for user decisions, corrections and tool evidence. Use query for ranked snippets, userQuery for user messages only, or sequence for an event or range. Use offset and limit for long text.',
  inputSchema: recallArguments,
  outputSchema: Schema.String,
  lockMode: 'none',
})

export const makeRecall = Effect.gen(function* () {
  const store = yield* ThreadStore
  const references = yield* Effect.serviceOption(ThreadReferences)

  const readReference = (
    threadId: ThreadId,
    runId: RunId,
    source: ThreadId,
    { log, sequence, offset, limit }: typeof recallArguments.Type,
  ) => {
    if (Option.isNone(references) || !log || (log.source && log.source !== 'user')) {
      return Effect.fail(
        new ToolFailure({ message: 'Referenced thread is unavailable for this request.' }),
      )
    }

    const bounds = sequence === undefined ? log : { from: sequence, through: sequence }
    const history = references.value(threadId, runId, source, bounds)

    if (sequence !== undefined) {
      return history.pipe(
        Effect.flatMap((events) =>
          Effect.fromResult(readReferencedInput(events, sequence, offset, limit)),
        ),
      )
    }

    return history.pipe(
      Effect.flatMap((events) => store.queryLog(source, events, { ...log, source: 'user' })),
      Effect.map((result) => JSON.stringify({ thread: threadReferenceId(source), ...result })),
    )
  }

  const queryLog = Effect.fnUntraced(function* (
    threadId: ThreadId,
    events: ReadonlyArray<ThreadEvent>,
    log: NonNullable<(typeof recallArguments.Type)['log']>,
  ) {
    const evidence =
      log.source === 'user'
        ? events
        : yield* store.evidence(threadId, events, log.from, log.through)

    const result = yield* store
      .queryLog(threadId, evidence, log)
      .pipe(Effect.catch(() => store.queryLog(threadId, events, log)))

    return JSON.stringify(result)
  })

  const readLocal = (threadId: ThreadId, { log, ...request }: typeof recallArguments.Type) => {
    const sequence = recallSequence(request)

    const history =
      log && (log.source || log.from !== undefined || log.through !== undefined)
        ? store.readLog(threadId, log)
        : (sequence === undefined
            ? store.read(threadId)
            : store.readForSequence(threadId, sequence)
          ).pipe(
            Effect.mapError(
              () => new ToolFailure({ message: 'Could not read the thread events.' }),
            ),
          )

    if (log) {
      return history.pipe(Effect.flatMap((events) => queryLog(threadId, events, log)))
    }

    const { userQuery, through = sequence, asOf = Number.MAX_SAFE_INTEGER } = request

    return history.pipe(
      Effect.flatMap((events) =>
        userQuery === undefined
          ? store.evidence(threadId, events, request.sequence, Math.min(through ?? asOf, asOf))
          : Effect.succeed(events),
      ),
      Effect.flatMap((events) => Effect.fromResult(recallEvents(events, request))),
    )
  }

  return recallTool.bind((args, { threadId, runId }) => {
    const { log, ...request } = args

    if (log && Object.keys(request).length > 0 && !canCombine(args)) {
      return Effect.fail(
        new ToolFailure({ message: 'Use log separately from other recall modes.' }),
      )
    }

    return log?.thread === undefined
      ? readLocal(threadId, args)
      : readReference(threadId, runId, log.thread, args)
  })
})
