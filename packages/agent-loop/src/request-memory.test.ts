import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { SummaryExcerpt, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import type { VisibleMemory } from './context-memory.ts'
import { priorRequests } from './memory-evidence.ts'
import { requestMemory } from './request-memory.ts'
import { sequenced } from './thread-events.test-utils.ts'
import { contextMessages, modelContext } from './thread-projections.ts'
import { ThreadStore } from './thread-store.ts'

const thread = ThreadId.make('orders')
const current = RunId.make('current')
const shared: VisibleMemory = { history: 'Private', entries: [] }
const topics = ['saffron', 'cumin', 'thyme', 'basil']

const request = (
  key: string,
  text: string,
  runId = RunId.make(key),
): ReadonlyArray<ThreadEventData> => [
  {
    _tag: 'InputQueued',
    inputId: InputId.make(key),
    text,
    delivery: 'Interrupt',
    attachments: [],
    mentions: [],
  },
  { _tag: 'InputAccepted', inputId: InputId.make(key), runId },
]

const cut = {
  _tag: 'HistoryCompacted' as const,
  runId: current,
  firstKept: 9,
  reason: 'Trigger' as const,
  summary: 'Earlier orders omitted.',
  dropped: 0,
  excerpts: topics.map((topic, index): SummaryExcerpt => ({
    category: 'Request',
    source: index * 2 + 1,
    text: `Order ${topic}`,
  })),
}

const prepare = (read: () => VisibleMemory | undefined) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore

    yield* store.appendBatch(thread, [
      ...topics.flatMap((topic) => request(topic, `Order ${topic} in ${topic} crates.`)),
      ...topics.flatMap((topic) =>
        request(`ask-${topic}`, `What did we decide about ${topic} before?`, current),
      ),
    ])

    const events = yield* store.read(thread)
    const compacted = sequenced([...events, cut])
    const context = modelContext(compacted)

    const memory = yield* requestMemory(
      store,
      thread,
      Option.none(),
      modelContext(events),
      events,
      () => Effect.sync(read),
      true,
      true,
    )

    const { messages } = yield* memory.include(contextMessages(context), context, cut)

    return JSON.stringify(messages.filter((message) => message._tag === 'RunNote'))
  }).pipe(Effect.provide(ThreadStore.sqlite(':memory:')), Effect.scoped, Effect.runPromise)

test('the newest look back uses the source limit before earlier ones', async () => {
  const notes = await prepare(() => shared)

  expect(notes).toContain('basil crates')
  expect(notes).toContain('thyme crates')
  expect(notes).toContain('cumin crates')
  expect(notes).not.toContain('saffron crates')
})

test('a cut restores nothing when memory was turned off after the request was planned', async () => {
  let reads = 0

  const notes = await prepare(() => (reads++ === 0 ? shared : undefined))

  expect(notes).not.toContain('crates')
})

test('a source whose summary line was shortened stays available to a look back', () => {
  const text = 'The saffron quantity changed. Use 57 boxes.'
  const item: SummaryExcerpt = { category: 'Request', source: 1, text }
  const ask = { text: 'What did we decide about saffron before?' }

  const sources = (summary: string) =>
    priorRequests({ ...cut, excerpts: [item], summary }, ask).map(({ source }) => source)

  expect(sources('- [1] The saffron quantity')).toEqual([1])
  expect(sources(`- [1] ${text}`)).toEqual([])
})
