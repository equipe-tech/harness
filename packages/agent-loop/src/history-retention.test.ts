import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'

import { operationalState } from './history-lineage.ts'
import { makeHistoryRetention, restoreHistory } from './history-retention.ts'
import { sequenced } from './thread-events.test-utils.ts'

const first = ThreadId.make('first')
const second = ThreadId.make('second')
const inputId = InputId.make('input')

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

test('restores queued input and its sequence after collection and rejects unreadable bytes', () => {
  const histories = makeHistoryRetention(8000)

  histories.retain(first, queued('keep 🦕 '.repeat(700)))

  histories.retain(second, queued('another '.repeat(700)))

  const prior = histories.get(first)

  if (!prior || !('packed' in prior)) {
    throw new Error('The first history was not retained under pressure')
  }

  const packed = {
    ...prior.packed,
    active: { deref: () => undefined, [Symbol.toStringTag]: 'WeakRef' as const },
  }

  const restored = restoreHistory({ ...prior, packed })
  const state = restored && operationalState(restored.events)

  expect(state?.lastSequence).toBe(1)
  expect(state?.queued.get(inputId)?.text).toBe('keep 🦕 '.repeat(700))

  expect(
    restoreHistory({ ...prior, packed: { ...packed, bytes: Uint8Array.of(0) } }),
  ).toBeUndefined()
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
