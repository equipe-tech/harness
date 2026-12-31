import { expect, test } from 'bun:test'

import { Effect, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'

import { postedMessage } from '../room-posts.fixture.ts'
import { loadRoomDrafts, SaveRoomDraft } from './saved-room-drafts.ts'

const store = SaveRoomDraft.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))
const { message, request } = postedMessage
const key = '["/work","release"]'
const text = (value: string) => ({ text: value, mentions: [] })

test('a 51st room evicts the oldest saved draft and an empty edit deletes only its own record', async () => {
  await Effect.gen(function* () {
    const storage = yield* KeyValueStore.KeyValueStore
    const prefix = 'harness/room-drafts/'

    yield* Effect.forEach(
      Array.from({ length: 50 }, (_, i) => 50 - i),
      (savedAt) =>
        storage.set(
          prefix + `["/work","${savedAt}"]`,
          JSON.stringify({
            savedAt,
            message: text('Earlier'),
            outgoing: null,
          }),
        ),
    )

    yield* SaveRoomDraft.make({ key, message, outgoing: null }).effect

    const keys = yield* storage.keys

    expect(keys).not.toContain(prefix + '["/work","1"]')
    expect(keys).toContain(prefix + key)
    expect(keys).toHaveLength(50)

    yield* SaveRoomDraft.make({ key, message: text(''), outgoing: null }).effect

    const kept = yield* loadRoomDrafts

    expect(kept.map((draft) => draft.key)).not.toContain(key)
    expect(kept).toHaveLength(49)
  }).pipe(Effect.provide(store), Effect.runPromise)
})

test('an unresolved outgoing post survives eviction of older ordinary drafts and reload', async () => {
  await Effect.gen(function* () {
    const storage = yield* KeyValueStore.KeyValueStore
    const prefix = 'harness/room-drafts/'
    const outgoing = { request, since: 5, message }

    yield* storage.set(
      prefix + key,
      JSON.stringify({ savedAt: 0, message: text('Next'), outgoing }),
    )

    for (let savedAt = 1; savedAt <= 50; savedAt++) {
      yield* storage.set(
        prefix + `["/work","${savedAt}"]`,
        JSON.stringify({ savedAt, message: text('Earlier'), outgoing: null }),
      )
    }

    yield* SaveRoomDraft.make({ key: '["/work","more"]', message, outgoing: null }).effect

    const kept = yield* loadRoomDrafts

    expect(kept).toContainEqual({ key, message: text('Next'), outgoing })
    expect(kept).toHaveLength(51)
    expect(yield* storage.keys).not.toContain(prefix + '["/work","1"]')
  }).pipe(Effect.provide(store), Effect.runPromise)
})
