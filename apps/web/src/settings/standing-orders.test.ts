import { expect, test } from 'bun:test'

import { Context, Effect, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'

import { OrdersDrafts } from './standing-orders.ts'

const project = '/work/harness'
const first = { text: 'First', revision: 1 }
const second = { text: 'Second', revision: 1 }

test('a tab removes or replaces only the draft that it stored itself', () =>
  Effect.gen(function* () {
    const tab = Effect.map(Layer.build(OrdersDrafts.layer), Context.get(OrdersDrafts))

    const one = yield* tab
    const two = yield* tab

    yield* one.keep(project, first)

    expect(yield* two.load(project)).toEqual(first)

    yield* two.keep(project, second)

    yield* one.keep(project, null)

    expect(yield* two.load(project)).toEqual(second)

    expect(yield* Effect.flip(one.keep(project, first))).toBe('Unsaved')

    yield* two.keep(project, null)

    expect(yield* two.load(project)).toBeNull()

    yield* one.keep(project, first)

    expect(yield* two.load(project)).toEqual(first)
  }).pipe(Effect.scoped, Effect.provide(KeyValueStore.layerMemory), Effect.runPromise))
