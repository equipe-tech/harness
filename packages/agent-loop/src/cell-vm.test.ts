import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { pooledPrelude } from './cell-prelude.ts'
import { compileCellRuntime } from './cell-runtime.ts'
import { makeCellVmCache } from './cell-vm.ts'

const preludeFilename = 'cell-prelude.js'

test('reuses the same QuickJS VM after a clean reset and clears guest state', async () => {
  const { wasm } = await Effect.runPromise(compileCellRuntime)

  const cache = makeCellVmCache()

  try {
    const first = await cache.acquire(wasm, '[]', pooledPrelude.source, preludeFilename)

    const write = first.vm.evalCode('globalThis.marker = 7')

    write.dispose()

    cache.reset()

    const second = await cache.acquire(wasm, '[]', pooledPrelude.source, preludeFilename)

    expect(second.vm).toBe(first.vm)

    const markerType = second.vm.evalCode('typeof globalThis.marker')

    try {
      expect(markerType.toString()).toBe('undefined')
    } finally {
      markerType.dispose()
    }
  } finally {
    cache.clear()
  }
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
