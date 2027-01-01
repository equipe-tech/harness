import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { Effect, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'

import { loadParticipantDrafts, SaveParticipantDraft } from './saved-participant-drafts.ts'

const store = SaveParticipantDraft.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))
const blank = { text: '', target: null, form: null, outgoing: null }
const deleted = ThreadId.make('deleted')
const other = ThreadId.make('other')

test('a blank draft removes only the record of its own conversation', async () => {
  await Effect.gen(function* () {
    yield* SaveParticipantDraft.make({ conversation: deleted, ...blank, text: 'Private' }).effect

    yield* SaveParticipantDraft.make({ conversation: other, ...blank, text: 'Kept' }).effect

    yield* SaveParticipantDraft.make({ conversation: deleted, ...blank }).effect

    const storage = yield* KeyValueStore.KeyValueStore

    expect(yield* storage.keys).toEqual(['harness/participant-drafts/other'])
    expect(yield* loadParticipantDrafts).toEqual([{ conversation: other, ...blank, text: 'Kept' }])
  }).pipe(Effect.provide(store), Effect.runPromise)
})

test('a deletion outlives the eviction of older drafts and refuses every later save', async () => {
  await Effect.gen(function* () {
    const save = (conversation: ThreadId, text: string) =>
      SaveParticipantDraft.make({ conversation, ...blank, text }).effect

    yield* save(deleted, 'Private')

    yield* SaveParticipantDraft.make({ conversation: deleted, ...blank, deleted: true }).effect

    yield* Effect.forEach(
      Array.from({ length: 52 }, (_, index) => index),
      (index) => save(ThreadId.make(String(index)), 'Kept'),
    )

    yield* save(deleted, '')

    yield* save(deleted, 'Private')

    const kept = yield* loadParticipantDrafts

    expect(kept).toHaveLength(50)
    expect(kept.every(({ text }) => text === 'Kept')).toBe(true)
  }).pipe(Effect.provide(store), Effect.runPromise)
})

test('an unresolved directed message survives the eviction of newer ordinary drafts', async () => {
  const outgoing = {
    participant: ThreadId.make('reviewer'),
    inputId: InputId.make('first-send'),
    text: 'Check the diff',
    status: 'Sending' as const,
    reason: null,
    unconfirmed: false,
  }

  await Effect.gen(function* () {
    const storage = yield* KeyValueStore.KeyValueStore
    const draft = { target: null, form: null, outgoing: null }

    yield* storage.set(
      'harness/participant-drafts/pending',
      JSON.stringify({ ...draft, text: '', outgoing, savedAt: 0 }),
    )

    for (let savedAt = 51; savedAt >= 1; savedAt--) {
      yield* storage.set(
        `harness/participant-drafts/${savedAt}`,
        JSON.stringify({ ...draft, text: 'Ordinary', savedAt }),
      )
    }

    const kept = yield* loadParticipantDrafts

    expect(kept).toHaveLength(51)
    expect(kept).toContainEqual({ conversation: ThreadId.make('pending'), ...blank, outgoing })

    const keys = yield* storage.keys

    expect(keys).toHaveLength(51)
    expect(keys).not.toContain('harness/participant-drafts/1')
    expect(keys).toContain('harness/participant-drafts/2')
  }).pipe(Effect.provide(store), Effect.runPromise)
})
