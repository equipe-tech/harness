import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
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
