import { expect, test } from 'bun:test'

import { makeBranchFilesCache } from './branch-files-cache.ts'

test('evicts the least recently used listings until the new tree fits the byte budget', () => {
  const cache = makeBranchFilesCache(1024)
  const files = ['a'.repeat(160)]

  cache.set('first', files)

  cache.set('second', files)

  expect(cache.get('first')).toEqual(files)

  cache.set('third', files)

  expect(cache.get('second')).toBeUndefined()
  expect(cache.get('first')).toEqual(files)
  expect(cache.get('third')).toEqual(files)

  const larger = ['b'.repeat(400)]

  cache.set('fourth', larger)

  expect(cache.get('first')).toBeUndefined()
  expect(cache.get('third')).toBeUndefined()
  expect(cache.get('fourth')).toEqual(larger)
})

test('skips an oversized listing without displacing a cached tree', () => {
  const cache = makeBranchFilesCache(1024)

  cache.set('small', ['main.ts'])

  cache.set(
    'large',
    Array.from({ length: 32 }, (_, index) => `${index}.ts`),
  )

  expect(cache.get('large')).toBeUndefined()
  expect(cache.get('small')).toEqual(['main.ts'])
})
