import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, Fiber } from 'effect'

import { operationalState } from './history-lineage.ts'
import { makeHistoryRetention, restoreHistory } from './history-retention.ts'
import { readHistoryRows } from './saved-thread-history.ts'
import { sequenced } from './thread-events.test-utils.ts'

const first = ThreadId.make('first')
const second = ThreadId.make('second')
const inputId = InputId.make('input')
const largeThread = (index: number) => ThreadId.make(`large-${index}`)

const queued = (text: string) => {
  const events = sequenced([
    { _tag: 'InputQueued', inputId, text, delivery: 'Interrupt', attachments: [], mentions: [] },
  ])

  const characters = JSON.stringify(events[0]).length

  return {
    events,
    sizes: Uint32Array.of(characters),
    characters,
    usedAt: 0,
    revision: 1,
    schema: 2,
  }
}

test('subscribed histories only use space left by agents and release the oldest detail first', () => {
  const agent = ThreadId.make('agent')
  const histories = makeHistoryRetention(10_000)
  const detail = queued('a'.repeat(3000))
  const running = queued('b'.repeat(5000))

  histories.retainDetail(first, detail)

  histories.retainDetail(second, detail)

  histories.retain(agent, running)

  expect(histories.detail(first)).toBeUndefined()
  expect(histories.detail(second)).toBe(detail)

  histories.retainDetail(first, running)

  expect(histories.detail(first)).toBeUndefined()
  expect(histories.detail(second)).toBe(detail)
  expect(histories.peek(agent)).toBe(running)

  histories.retainDetail(first, detail)

  expect(histories.detail(first)).toBe(detail)
  expect(histories.detail(second)).toBeUndefined()

  histories.expire(300_000)

  expect(histories.detail(first)).toBeUndefined()
})

test('a large displaced history supports a tail read without renewing its idle deadline', () => {
  const original = queued('a'.repeat(2_100_000))
  const histories = makeHistoryRetention(original.characters)

  histories.retain(first, original)

  histories.retain(second, { ...original, usedAt: 1000 })

  histories.expire(299_999)

  expect(histories.peek(first)).toBeUndefined()
  expect(histories.get(first)).toBe(original)

  histories.expire(300_000)

  expect(histories.get(first)).toBeUndefined()
  expect(histories.peek(second)?.usedAt).toBe(1000)
})

test('promoting a prefix from a weak history cannot displace a resident run', () => {
  const histories = makeHistoryRetention(2_200_000)
  const original = queued('a'.repeat(2_100_000))
  const prior = { _tag: 'RunEnded', runId: RunId.make('earlier') } as const
  const events = sequenced([prior, ...original.events])
  const prefix = JSON.stringify(events[0]).length
  const reduced = { ...original, events: events.slice(1) }
  const other = queued('b'.repeat(1_800_000))

  histories.retain(first, reduced)

  histories.retain(second, other)

  const weak = histories.get(first)

  if (!weak) {
    throw new Error('Expected the displaced history to remain reachable')
  }

  expect(histories.peek(first)?.characters).toBeUndefined()
  expect(weak).toBe(reduced)

  histories.retainPrefix(first, weak, {
    ...original,
    events,
    characters: prefix + original.characters,
    sizes: Uint32Array.of(prefix, original.characters),
  })

  expect(histories.peek(first)?.characters).toBeUndefined()
  expect(histories.peek(second)).toBe(other)
})

test('recent large histories have a bounded lookup that respects invalidation', () => {
  const original = queued('a'.repeat(2_100_000))
  const histories = makeHistoryRetention(original.characters)

  for (let index = 0; index < 18; index++) {
    histories.retain(largeThread(index), original)
  }

  expect(histories.get(largeThread(0))).toBeUndefined()
  expect(histories.get(largeThread(1))).toBe(original)

  histories.forget(largeThread(1))

  expect(histories.get(largeThread(1))).toBeUndefined()
  expect(histories.get(largeThread(2))).toBe(original)

  histories.clear()

  expect(histories.get(largeThread(2))).toBeUndefined()
})

const collected = { deref: () => undefined, [Symbol.toStringTag]: 'WeakRef' as const }

test('restores queued input and its sequence after collection and rejects unreadable bytes', () => {
  const histories = makeHistoryRetention(8000)

  histories.retain(first, queued('keep 🦕 '.repeat(700)))

  histories.retain(second, queued('another '.repeat(700)))

  const prior = histories.get(first)

  if (!prior || !('packed' in prior)) {
    throw new Error('The first history was not retained under pressure')
  }

  const packed = { ...prior.packed, active: collected }

  const restored = restoreHistory({ ...prior, packed })
  const state = restored && operationalState(restored.events)

  expect(state?.lastSequence).toBe(1)
  expect(state?.queued.get(inputId)?.text).toBe('keep 🦕 '.repeat(700))

  expect(
    restoreHistory({ ...prior, packed: { ...packed, bytes: Uint8Array.of(0) } }),
  ).toBeUndefined()
})

const replyRow = {
  sequence: 2,
  recordedAt: 2,
  payload: JSON.stringify({
    _tag: 'ToolCallFinished',
    runId: 'run',
    toolCallId: 'read',
    nested: { cellId: 'cell', line: 1 },
    outcome: { _tag: 'Completed', content: 'a'.repeat(32_768) },
  }),
}

const queuedRow = (text: string) => ({
  sequence: 1,
  recordedAt: 1,
  payload: JSON.stringify({
    _tag: 'InputQueued',
    inputId,
    text,
    delivery: 'Interrupt',
    attachments: [],
    mentions: [],
  }),
})

const prefixRow = queuedRow('b'.repeat(2000))

test('a tail skips only the validated row at its cursor and migrates the following event', () =>
  Effect.gen(function* () {
    const cursor = { sequence: 1, recordedAt: 1, payload: null }
    const next = { sequence: 2, recordedAt: 2 }

    const question = {
      ...next,
      payload:
        '{"_tag":"QuestionAsked","runId":"run","toolCallId":"ask","question":"Where?","options":["Here"]}',
    }

    const tail = yield* readHistoryRows([cursor, question], 1)

    expect(tail.events).toMatchObject([
      {
        sequence: 2,
        _tag: 'QuestionAsked',
        questions: [{ question: 'Where?', field: 'SingleChoice', options: [{ label: 'Here' }] }],
      },
    ])

    expect(tail.sizes).toEqual(Uint32Array.of(question.payload.length))

    for (const invalid of [
      [{ ...cursor, recordedAt: -1 }],
      [{ ...next, payload: null }],
      [cursor, { ...next, payload: null }],
      [cursor, { ...next, payload: 'null' }],
      [cursor, { ...next, payload: '{' }],
    ]) {
      expect((yield* Effect.flip(readHistoryRows(invalid, 1)))._tag).toBe('SchemaError')
    }
  }).pipe(Effect.runPromise))

const loadRows = async (rows: ReadonlyArray<typeof replyRow>, allowance: number) => ({
  ...(await Effect.runPromise(readHistoryRows(rows, 0, allowance))),
  usedAt: 0,
  revision: 1,
  schema: 2,
})

const reply = (sequence: number, content: string) => ({
  sequence,
  recordedAt: sequence,
  payload: JSON.stringify({
    _tag: 'ToolCallFinished',
    runId: 'run',
    toolCallId: `call-${sequence}`,
    outcome: { _tag: 'Completed', content },
  }),
})

test('the first reply in every decode batch needs its own space', async () => {
  const large = queuedRow('q'.repeat(1_048_576))
  const text = 'a'.repeat(2048)

  const together = await loadRows([large, reply(2, text), reply(3, text)], 0)

  const apart = await loadRows([reply(1, text), { ...large, sequence: 2 }, reply(3, text)], 0)

  const histories = makeHistoryRetention(1_052_000)

  histories.retain(first, together)

  histories.retain(second, apart)

  expect(histories.peek(first)?.events).toHaveLength(3)
  expect(histories.peek(second)).toBeUndefined()
})

test('only equal replies share space and a packed history must fit again after restore', async () => {
  const text = '🦕'.repeat(1024)
  const different = `${text.slice(0, -2)}🦖`

  const repeated = await loadRows([reply(1, text), reply(2, text)], 0)

  const distinct = await loadRows([reply(1, text), reply(2, different)], 0)

  const histories = makeHistoryRetention(3000)

  histories.retain(first, repeated)

  histories.retain(second, distinct)

  expect(histories.peek(first)?.events).toMatchObject([
    { toolCallId: 'call-1', outcome: { content: text } },
    { toolCallId: 'call-2', outcome: { content: text } },
  ])

  expect(histories.peek(second)).toBeUndefined()
  expect(distinct.events[1]).toMatchObject({ outcome: { content: different } })

  const tight = makeHistoryRetention(2400)

  tight.retain(first, repeated)

  expect(tight.peek(first)).toBeUndefined()

  histories.retain(second, queued('b'.repeat(1800)))

  const held = histories.get(first)

  if (!held || !('packed' in held)) {
    throw new Error('Expected a compressed history')
  }

  const restored = restoreHistory({ ...held, packed: { ...held.packed, active: collected } })

  if (!restored) {
    throw new Error('Could not restore the compressed history')
  }

  expect(restored.events).toEqual(repeated.events)

  histories.forget(first)

  histories.retain(first, restored)

  expect(histories.peek(first)).toBeUndefined()
  expect(histories.peek(second)).toBeDefined()
})

test('a live reserve array keeps shared replies when it can return with a prefix', async () => {
  const text = 'a'.repeat(2048)
  const rows = [reply(2, text), reply(3, text)]

  const active = await loadRows(rows, 0)

  const complete = await loadRows([queuedRow('before'), ...rows], 0)

  const histories = makeHistoryRetention(3000)

  histories.retain(first, active)

  histories.retain(second, queued('b'.repeat(1800)))

  const held = histories.get(first)

  if (!held || !('packed' in held)) {
    throw new Error('Expected a compressed history')
  }

  histories.forget(second)

  const live = restoreHistory(held)

  if (!live) {
    throw new Error('Expected a live history')
  }

  expect(live.events).toBe(active.events)
  expect(histories.extendPacked(first, held, live)).toBe(false)

  histories.retainPrefix(first, held, complete)

  expect(histories.peek(first)?.prefix?.events[1]).toBe(active.events[0])
})

test('a reader can stop after a large event before decoding the following row', () =>
  Effect.gen(function* () {
    let read = false

    const next = {
      ...replyRow,
      get payload() {
        read = true

        return replyRow.payload
      },
    }

    const first = queuedRow('x'.repeat(1_048_576))

    const loading = yield* Effect.forkScoped(readHistoryRows([first, next], 0), {
      startImmediately: true,
    })

    yield* Fiber.interrupt(loading)

    expect(loading.pollUnsafe()?._tag).toBe('Failure')
    expect(read).toBe(false)
  }).pipe(Effect.scoped, Effect.runPromise))

test('a restored prefix charges only the incoming events absent from the active history', async () => {
  const active = await loadRows([replyRow], Infinity)

  const complete = await loadRows([prefixRow, replyRow], 0)

  const tight = makeHistoryRetention(34_000)
  const room = makeHistoryRetention(36_000)

  for (const histories of [tight, room]) {
    histories.retain(first, active)

    histories.retainPrefix(first, active, complete)
  }

  expect(tight.peek(first)?.prefix).toBeUndefined()
  expect(room.peek(first)?.prefix?.characters).toBe(prefixRow.payload.length)
  expect(room.peek(first)?.prefix?.events[1]).toBe(active.events[0])
})

test('a displaced compressed reply cannot claim space held by another active thread', async () => {
  const active = await loadRows([replyRow], 0)

  const complete = await loadRows([prefixRow, replyRow], 0)

  const other = queued('c'.repeat(4500))
  const histories = makeHistoryRetention(8000)
  const undersized = makeHistoryRetention(4000)

  undersized.retain(first, active)

  expect(undersized.get(first)).toBeUndefined()

  histories.retain(first, active)

  histories.retain(second, other)

  expect(histories.get(first)).toBe(active)
  expect(histories.peek(first)).toBeUndefined()

  histories.retainPrefix(first, active, complete)

  expect(histories.peek(first)).toBeUndefined()
  expect(histories.peek(second)).toBe(other)
})

test('an incoming history can use the full budget even when compressed histories were held', () => {
  const histories = makeHistoryRetention(8000)

  histories.retain(first, queued('a'.repeat(6000)))

  histories.retain(second, queued('b'.repeat(6000)))

  expect(histories.get(first)).toBeDefined()

  const incoming = queued('')
  const text = 'x'.repeat(8000 - incoming.characters)
  const third = ThreadId.make('third')

  histories.retain(third, queued(text))

  expect(histories.get(first)).toBeUndefined()
  expect(histories.get(second)).toBeUndefined()
  expect(histories.peek(third)?.characters).toBe(8000)
})

test('a packed view reclaims its own space for an exact fit only after its sibling leaves', () => {
  const original = queued('a'.repeat(6000))
  const sibling = queued('b'.repeat(200))
  const capacity = original.characters + sibling.characters
  const histories = makeHistoryRetention(capacity)

  histories.retain(first, original)

  histories.retain(second, queued('c'.repeat(3000)))

  histories.forget(second)

  histories.retain(second, sibling)

  const prior = histories.get(first)

  if (!prior) {
    throw new Error('Expected a retained history')
  }

  const current = { ...original, usedAt: 1000 }

  expect(histories.extendPacked(first, prior, current)).toBe(true)
  expect(histories.peek(second)).toBe(sibling)

  histories.expire(300_000)

  const recent = histories.get(first)

  if (!recent || !('packed' in recent)) {
    throw new Error('The active history expired')
  }

  expect(histories.peek(second)).toBeUndefined()

  const expanded = {
    ...current,
    events: sequenced([...original.events, ...sibling.events]),
    characters: capacity,
    sizes: Uint32Array.of(original.characters, sibling.characters),
  }

  expect(histories.extendPacked(first, recent, expanded)).toBe(false)
})

test('restores appended events from the reserve and charges the tail to its budget', () => {
  const histories = makeHistoryRetention(8000)
  const original = queued('a'.repeat(6000))

  histories.retain(first, original)

  histories.retain(second, queued('b'.repeat(6000)))

  const prior = histories.get(first)

  if (!prior || !('packed' in prior)) {
    throw new Error('Expected a compressed history')
  }

  const runId = RunId.make('run')
  const accepted = { _tag: 'InputAccepted', inputId, runId, sequence: 2, recordedAt: null } as const
  const characters = JSON.stringify(accepted).length

  const next = {
    ...original,
    characters: original.characters + characters,
    events: [...original.events, accepted],
    sizes: Uint32Array.of(original.characters, characters),
  }

  expect(histories.extendPacked(first, prior, next)).toBe(true)

  const updated = histories.get(first)

  if (!updated || !('packed' in updated)) {
    throw new Error('Expected the appended history in the reserve')
  }

  expect(updated.packed.bytes).toBe(prior.packed.bytes)

  const restored = restoreHistory({
    ...updated,
    packed: {
      ...updated.packed,
      active: { deref: () => undefined, [Symbol.toStringTag]: 'WeakRef' },
    },
  })

  expect(restored?.events.at(-1)).toEqual(accepted)
  expect(restored && operationalState(restored.events)?.queued.size).toBe(0)

  const append = (entry: ReturnType<typeof queued>, text: string) => {
    const tail = queued(text.repeat(400))

    return {
      ...entry,
      characters: entry.characters + tail.characters,
      events: sequenced([...entry.events, ...tail.events]),
      sizes: Uint32Array.of(...entry.sizes, tail.characters),
    }
  }

  const once = append(next, 'c')

  expect(histories.extendPacked(first, updated, once)).toBe(true)

  const held = histories.get(first)

  if (!held || !('packed' in held)) {
    throw new Error('Expected the first small append to fit')
  }

  expect(histories.extendPacked(first, held, append(once, 'd'))).toBe(false)
  expect(histories.get(first)).toBe(held)

  expect(held.packed.tail).toMatchObject([
    accepted,
    { _tag: 'InputQueued', sequence: 3, text: 'c'.repeat(400) },
  ])
})
