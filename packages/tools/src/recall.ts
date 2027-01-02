import { MemoryReader } from '@harness/agent-loop/context-memory'
import {
  recallEvents,
  recallSequence,
  recallToolName,
  readReferencedEvent,
} from '@harness/agent-loop/thread-recall'
import { inaccessible, ThreadStore } from '@harness/agent-loop/thread-store'
import type { FileOperations } from '@harness/agent-loop/tool-registry'
import { compileTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ThreadId, RunId } from '@harness/contracts/ids'
import { threadReferenceId } from '@harness/contracts/mention'
import { Effect, Option, Schema } from 'effect'

import { patchFileOperations } from './apply-patch.ts'
import { read } from './read.ts'
import { recallMemory, SavedNotes } from './recall-memory.ts'
import {
  filters,
  keywords,
  recallSessions,
  referenceId,
  Sessions,
  ThreadReferences,
} from './session-recall.ts'

const fileOperations: FileOperations = ({ name, arguments: input, nested }) => {
  if (name === 'read') {
    return read.fileOperations(input, nested)
  }

  return name === 'apply_patch' ? patchFileOperations(input, nested) : []
}

const sequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

const recallArguments = Schema.Struct({
  sessions: Schema.optionalKey(Sessions),
  memory: Schema.optionalKey(SavedNotes),
  log: Schema.optionalKey(
    Schema.Struct({
      thread: Schema.optionalKey(
        referenceId.annotate({
          description:
            'ID from sessions or [[thread:ID]]. References grant only user text in this project.',
        }),
      ),
      ...filters,
      relatedTo: Schema.optionalKey(
        sequence.annotate({ description: 'Only evidence in the same run as this visible event.' }),
      ),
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

const withoutOwnThread = (
  request: typeof recallArguments.Type,
  caller: ThreadId,
): typeof recallArguments.Type => {
  if (request.log?.thread !== caller) {
    return request
  }

  const { log, ...rest } = request
  const { thread: _own, ...query } = log

  return Object.keys(query).length === 0 && Object.keys(rest).length > 0
    ? rest
    : { ...rest, log: query }
}

const recallTool = compileTool({
  name: recallToolName,
  scriptInputKey: 'topic',
  description:
    'Recall this thread. Pass a topic string for user decisions, corrections and tool evidence. Use query for ranked snippets, userQuery for user messages only, or sequence for an event or range. Use offset and limit for long text.',
  inputSchema: recallArguments,
  outputSchema: Schema.String,
  lockMode: 'none',
  readOnly: true,
})

export const makeRecall = Effect.gen(function* () {
  const store = yield* ThreadStore
  const references = yield* Effect.serviceOption(ThreadReferences)
  const memory = Option.getOrUndefined(yield* Effect.serviceOption(MemoryReader))

  const readReference = (
    threadId: ThreadId,
    runId: RunId,
    source: ThreadId,
    { log, sequence, offset, limit }: typeof recallArguments.Type,
  ) => {
    if (Option.isNone(references) || !log) {
      return Effect.fail(inaccessible())
    }

    const access = references.value.access(threadId, runId)

    if (sequence !== undefined) {
      return store
        .readLog(source, { from: sequence, through: sequence }, access)
        .pipe(
          Effect.flatMap((events) =>
            Effect.fromResult(readReferencedEvent(events, sequence, offset, limit)),
          ),
        )
    }

    return store
      .searchLog(source, log, fileOperations, access)
      .pipe(
        Effect.map((result) => JSON.stringify({ thread: threadReferenceId(source), ...result })),
      )
  }

  const readLocal = (threadId: ThreadId, { log, ...request }: typeof recallArguments.Type) => {
    if (log) {
      return store
        .searchLog(threadId, log, fileOperations)
        .pipe(Effect.map((result) => JSON.stringify(result)))
    }

    const sequence = recallSequence(request)

    const history = (
      sequence === undefined ? store.read(threadId) : store.readForSequence(threadId, sequence)
    ).pipe(Effect.mapError(() => new ToolFailure({ message: 'Could not read the thread events.' })))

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

  return recallTool.bind((given, { threadId, runId }) => {
    const args = withoutOwnThread(given, threadId)

    if (args.memory) {
      return Object.keys(args).length === 1
        ? recallMemory(memory, threadId, args.memory)
        : Effect.fail(
            new ToolFailure({ message: 'Use memory separately from other recall modes.' }),
          )
    }

    if (args.sessions) {
      return Object.keys(args).length === 1
        ? recallSessions(
            store,
            Option.getOrUndefined(references),
            threadId,
            runId,
            args.sessions,
            fileOperations,
          )
        : Effect.fail(
            new ToolFailure({ message: 'Use sessions separately from other recall modes.' }),
          )
    }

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
