import { expect, test } from 'bun:test'

import { Effect, Fiber } from 'effect'

import { makeFileNameDistance } from './file-name-distance.ts'
import { rankedPathList } from './files.ts'

test('the edit budget covers gaps on either side across successive comparisons', () => {
  const distance = makeFileNameDistance('abcdefghijkl')

  expect(distance('cdefghijklab')).toBe(4)
  expect(distance('klabcdefghij')).toBe(4)
  expect(distance('abcxefghi')).toBe(4)
  expect(distance('00abcxefghijkl0')).toBe(4)
  expect(distance('badcfehgijkl')).toBe(4)
  expect(distance('badcfehgjikl')).toBe(Infinity)
  expect(distance('0000abcdefghijkl')).toBe(4)
  expect(distance('00000abcdefghijkl')).toBe(Infinity)
  expect(distance('abcdefghijkl')).toBe(0)
  expect(distance('xyzxyzxyzxyz')).toBe(Infinity)
  expect(distance('bacdefghijkl')).toBe(1)
  expect(makeFileNameDistance('abcdefghijklmnop')('badcfehgjiklmnop')).toBe(Infinity)
})

test('adjacent transpositions cannot overlap another edit and use UTF-16 positions', () => {
  const short = makeFileNameDistance('ab')
  const prefix = makeFileNameDistance('prefixca')

  expect(makeFileNameDistance('abcafile')('acfile')).toBe(2)
  expect(short('ba')).toBe(1)
  expect(short('cd')).toBe(Infinity)
  expect(prefix('prefixac')).toBe(1)
  expect(prefix('prefixabc')).toBe(Infinity)
  expect(makeFileNameDistance('prefixcaz')('prefixabcz')).toBe(3)
  expect(makeFileNameDistance('😸😸😸')('😹😹😸')).toBe(2)
})

test('a later batch can replace earlier stems and directory matches with shallower exact names', async () => {
  const paths = [
    'lib/hadnler.png',
    'hcnxler',
    'hadnler/file.ts',
    'a/b/HANDLER',
    ...Array.from({ length: 512 }, (_, index) => `ignored-${index}.log`),
    'handler',
    'src/handler.ts',
    'handler-extra.ts',
  ]

  expect(await Effect.runPromise(rankedPathList(paths, './Handler', 6))).toEqual([
    'handler',
    'a/b/HANDLER',
    'handler-extra.ts',
    'src/handler.ts',
    'hadnler/file.ts',
    'lib/hadnler.png',
  ])
})

test('a path query compares the trailing components and keeps the full original name', async () => {
  const paths = ['ui/edti.ts', 'a/Ui/edit.ts', 'a/ui/edti.ts', 'a/ui/edti.ts/demo.ts', 'edit.ts']

  expect(await Effect.runPromise(rankedPathList(paths, 'ui/edit.ts', 20))).toEqual([
    'a/Ui/edit.ts',
    'ui/edti.ts',
    'a/ui/edti.ts',
    'edit.ts',
  ])
})

test('an interrupted branch search leaves the remainder of its input unread', async () => {
  let started = false
  let exhausted = false

  function* names() {
    started = true

    for (let index = 0; index < 10_000; index++) {
      yield `src/project/test-${index}.ts`
    }

    exhausted = true
  }

  await Effect.runPromise(
    Effect.gen(function* () {
      const search = yield* rankedPathList(names(), 'prjoect', 50).pipe(
        Effect.forkChild({ startImmediately: true }),
      )

      yield* Fiber.interrupt(search)
    }),
  )

  expect(started).toBe(true)
  expect(exhausted).toBe(false)
})
