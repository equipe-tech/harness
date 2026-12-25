import { expect, test } from 'bun:test'

import { Clock, Effect } from 'effect'
import { TestClock } from 'effect/testing'

import { pooledPrelude } from './cell-prelude.ts'
import { compileCellRuntime } from './cell-runtime.ts'
import { makeCellVmCache } from './cell-vm.ts'

const preludeFilename = 'cell-prelude.js'

test('reuses the same QuickJS VM after a clean reset and clears guest state', async () => {
  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const { wasm } = yield* compileCellRuntime
      const cache = makeCellVmCache(yield* Clock.Clock)

      yield* Effect.addFinalizer(() => Effect.sync(() => cache.clear()))

      const acquire = Effect.promise(() =>
        cache.acquire(wasm, '[]', pooledPrelude.source, preludeFilename),
      )

      const first = yield* acquire

      first.vm.evalCode('globalThis.marker = 7').dispose()

      yield* TestClock.adjust('500 millis')

      const firstNow = first.vm.evalCode('performance.now()')
      const firstElapsed = firstNow.toNumber()

      firstNow.dispose()

      cache.reset()

      yield* TestClock.adjust('500 millis')

      const second = yield* acquire
      const markerHandle = second.vm.evalCode('typeof globalThis.marker')
      const startHandle = second.vm.evalCode('performance.now()')

      yield* TestClock.adjust('12500 micros')

      const laterHandle = second.vm.evalCode('performance.now()')

      const result = {
        reused: second.vm === first.vm,
        firstElapsed,
        markerType: markerHandle.toString(),
        secondStart: startHandle.toNumber(),
        secondLater: laterHandle.toNumber(),
      }

      markerHandle.dispose()

      startHandle.dispose()

      laterHandle.dispose()

      return result
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  )

  expect(observed).toEqual({
    reused: true,
    firstElapsed: 500,
    markerType: 'undefined',
    secondStart: 0,
    secondLater: 12.5,
  })
})

test('evicts and replaces a QuickJS VM whose linear memory exceeds the reuse cap', async () => {
  const { wasm } = await Effect.runPromise(compileCellRuntime)

  const cache = makeCellVmCache()

  try {
    const oversized = await cache.acquire(wasm, '[]', pooledPrelude.source, preludeFilename)

    const allocation = oversized.vm.evalCode('new Uint8Array(6 * 1024 * 1024).byteLength')

    try {
      expect(allocation.toNumber()).toBe(6_291_456)
    } finally {
      allocation.dispose()
    }

    cache.reset()

    const replacement = await cache.acquire(wasm, '[]', pooledPrelude.source, preludeFilename)

    expect(replacement.vm).not.toBe(oversized.vm)
  } finally {
    cache.clear()
  }
})
