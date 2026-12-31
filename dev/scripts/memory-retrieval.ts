import { Effect, Result, Schema, Stream } from 'effect'

import { makeLogSearch } from '../../packages/agent-loop/src/thread-log.ts'
import { searchEvents } from '../../packages/agent-loop/src/thread-recall.ts'
import { InputId, ResponseId, RunId, ThreadId } from '../../packages/contracts/src/ids.ts'
import type { ThreadEvent, ThreadEventData } from '../../packages/contracts/src/thread-event.ts'

const Item = Schema.Struct({
  question_id: Schema.NonEmptyString,
  question_type: Schema.NonEmptyString,
  question: Schema.NonEmptyString,
  answer_session_ids: Schema.Array(Schema.NonEmptyString),
  haystack_session_ids: Schema.Array(Schema.NonEmptyString),
  haystack_sessions: Schema.Array(
    Schema.Array(
      Schema.Struct({
        role: Schema.Literals(['user', 'assistant']),
        content: Schema.String,
      }),
    ),
  ),
})

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Item))

const fixture = ({ haystack_session_ids: ids, haystack_sessions: sessions }: typeof Item.Type) => {
  const events: Array<ThreadEvent> = []
  const bySequence = new Map<number, string>()

  for (const [index, turns] of sessions.entries()) {
    const session = ids[index]

    if (!session) {
      throw new Error('Missing session id.')
    }

    const append = (event: ThreadEventData) => {
      const sequence = events.length + 1

      bySequence.set(sequence, session)

      events.push({ ...event, sequence, recordedAt: null })
    }

    for (const turn of turns) {
      const id = String(events.length + 1)
      const runId = RunId.make(id)

      if (turn.role === 'user') {
        const inputId = InputId.make(id)

        append({
          _tag: 'InputQueued',
          inputId,
          text: turn.content,
          attachments: [],
          mentions: [],
          delivery: 'Interrupt',
        })

        append({ _tag: 'InputAccepted', inputId, runId })
      } else {
        append({
          _tag: 'ItemCompleted',
          runId,
          responseId: ResponseId.make(id),
          item: { _tag: 'AssistantText', text: turn.content },
        })
      }
    }
  }

  return { events, bySequence }
}

export const searchTerms = (question: string) => {
  const terms = new Set(question.toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu))

  return [...terms]
    .sort((a, b) => b.length - a.length)
    .slice(0, 16)
    .join(' ')
}

const makeRetrievalMeasurement = Effect.map(makeLogSearch, ({ query: read }) =>
  Effect.fnUntraced(function* (input: string, index: number) {
    const item = decode(input)
    const { question, question_id: id, question_type: type, answer_session_ids: sources } = item
    const { events, bySequence } = fixture(item)
    const search = searchTerms(question)
    const thread = ThreadId.make(id)
    const abstention = id.endsWith('_abs')
    const expected = new Set(sources)

    if (
      item.haystack_sessions.length !== item.haystack_session_ids.length ||
      (!abstention && !expected.size) ||
      sources.some((key) => !item.haystack_session_ids.includes(key))
    ) {
      throw new Error('Missing evidence sessions.')
    }

    const score = (positions: ReadonlyArray<number>) =>
      new Set(
        positions
          .values()
          .map((position) => bySequence.get(position))
          .filter((session) => session !== undefined && expected.has(session)),
      ).size

    const before = performance.now()
    const matches = Result.getOrThrow(searchEvents(events, search, 1)).sequences
    const scanned = performance.now()
    const result = yield* read(thread, events, { search })
    const built = performance.now()
    const repeated = yield* read(thread, events, { search })
    const end = performance.now()

    if (JSON.stringify(result) !== JSON.stringify(repeated)) {
      throw new Error('Inconsistent results on repeated lookup.')
    }

    return {
      index,
      type,
      abstention,
      sources: expected.size,
      matches: score(matches),
      indexed: score(result.events.map((event) => event.sequence)),
      scanMs: scanned - before,
      firstMs: built - scanned,
      repeatMs: end - built,
    }
  }),
)

const run = Effect.gen(function* () {
  const path = process.argv[2]

  const items = Stream.fromReadableStream({
    evaluate: () => (path ? Bun.file(path) : Bun.stdin).stream(),
    onError: (error) => error,
  }).pipe(Stream.decodeText(), Stream.splitLines)

  const measure = yield* makeRetrievalMeasurement
  let count = 0

  yield* Stream.runForEach(items, (input) =>
    measure(input, count++).pipe(Effect.map((result) => console.log(JSON.stringify(result)))),
  )

  if (count === 0) {
    throw new Error('No benchmark items.')
  }
})

if (import.meta.main) {
  await Effect.runPromise(Effect.scoped(run))
}
