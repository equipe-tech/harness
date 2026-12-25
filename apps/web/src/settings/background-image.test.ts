import { expect, test } from 'bun:test'

import { Effect, Equal } from 'effect'
import { KeyValueStore } from 'effect/persistence'

import { loadBackgroundImage } from './background-image.ts'

test('a malformed wallpaper does not break restoration or prevent a later valid load', async () => {
  const [broken, valid] = await Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore

    yield* store.set('harness/background-image', 'data:image/jpeg;base64,A')

    const invalid = yield* loadBackgroundImage

    yield* store.set('harness/background-image', 'data:image/jpeg;base64,/9j/2Q==')

    return [invalid, yield* loadBackgroundImage]
  }).pipe(Effect.provide(KeyValueStore.layerMemory), Effect.runPromise)

  expect(broken).toBeNull()
  expect(valid?.type).toBe('image/jpeg')

  expect(await valid?.bytes()).toEqual(new Uint8Array([255, 216, 255, 217]))
})

test('tells two images of the same size and type apart', async () => {
  const [first, second] = await Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore

    yield* store.set('harness/background-image', 'data:image/jpeg;base64,/9j/2Q==')

    const before = yield* loadBackgroundImage

    yield* store.set('harness/background-image', 'data:image/jpeg;base64,/9j/2A==')

    return [before, yield* loadBackgroundImage]
  }).pipe(Effect.provide(KeyValueStore.layerMemory), Effect.runPromise)

  expect(first?.size).toBe(second?.size)
  expect(Equal.equals(first, second)).toBe(false)
  expect(Equal.equals(first, first)).toBe(true)
})
