import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { SummaryExcerpt, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import type { VisibleMemory } from './context-memory.ts'
import { recallInstructions } from './history-compaction.ts'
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
  firstKept: 11,
  reason: 'Trigger' as const,
  summary: 'Earlier orders omitted.',
  dropped: 0,
  excerpts: topics.map((topic, index): SummaryExcerpt => ({
    category: 'Request',
    source: index * 2 + 3,
    text: `Order ${topic}`,
  })),
}

const prepare = (
  read: () => VisibleMemory | undefined,
  { removed = 4000, onRead = () => {} }: { removed?: number; onRead?: () => void } = {},
) =>
  Effect.gen(function* () {
    const saved = yield* ThreadStore

    const store = ThreadStore.of({
      ...saved,
      readLog: (...query) => Effect.tap(saved.readLog(...query), () => Effect.sync(onRead)),
    })

    yield* store.appendBatch(thread, [
      ...request('stock', 'x'.repeat(removed)),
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

    return {
      notes: JSON.stringify(messages.filter((message) => message._tag === 'RunNote')),
      before: JSON.stringify(contextMessages(modelContext(events))).length,
      after: JSON.stringify(messages).length + recallInstructions(context, true).length,
    }
  }).pipe(Effect.provide(ThreadStore.sqlite(':memory:')), Effect.scoped, Effect.runPromise)

test('the newest look back uses the source limit before earlier ones', async () => {
  const { notes } = await prepare(() => shared)

  expect(notes).toContain('basil crates')
  expect(notes).toContain('thyme crates')
  expect(notes).toContain('cumin crates')
  expect(notes).not.toContain('saffron crates')
})

test('a cut restores nothing when memory was turned off after the request was planned', async () => {
  let reads = 0

  const { notes } = await prepare(() => (reads++ === 0 ? shared : undefined))

  expect(notes).not.toContain('crates')
})

test('memory turned off while a source is read keeps the source out of the request', async () => {
  let enabled = true

  const { notes } = await prepare(() => (enabled ? shared : undefined), {
    onRead: () => {
      enabled = false
    },
  })

  expect(notes).not.toContain('crates')
})

test('restored sources never make the request after a cut larger than the one before it', async () => {
  const { notes, before, after } = await prepare(() => shared, { removed: 500 })

  expect(notes).toContain('basil crates')
  expect(after).toBeLessThan(before)
})

test('a look back restores a later correction only when it shares the topic', () => {
  const ask = { text: 'What did we decide about saffron before?' }

  const sources = (correction: string) =>
    priorRequests(
      {
        ...cut,
        excerpts: ['Order saffron in crates', correction].map((text, index) => ({
          category: 'Request',
          source: index + 1,
          text,
        })),
      },
      ask,
    ).map(({ source }) => source)

  expect(sources('Correction: use 51 crates')).toEqual([1, 2])
  expect(sources('Correction: the invoice goes to Marta')).toEqual([1])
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
