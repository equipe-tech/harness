import { expect, test } from 'bun:test'

import { resolvedPath } from './terminal-file-links.ts'

test('resolves a printed path against the directory that the shell reported', () => {
  expect(resolvedPath('../src/./cart.ts', '/work/app/tests')).toBe('/work/app/src/cart.ts')

  expect(resolvedPath('./src/cart.ts', undefined)).toBe('src/cart.ts')

  expect(resolvedPath('/work/app/a.ts', '/other')).toBe('/work/app/a.ts')
})
