import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'

import { sourceDigest, verifiedSource } from './source-snapshot.ts'

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const source = yield* fs.makeTempDirectoryScoped()
  const copy = yield* fs.makeTempDirectoryScoped()
  const paths = ['unpinned.ts']
  const file = join(source, 'unpinned.ts')

  yield* fs.writeFileString(file, 'export const size = 1')

  const before = { commit: 'first', changed: paths, digest: yield* sourceDigest(source, paths) }

  yield* fs.writeFileString(file, 'export const size = 2')

  yield* fs.copyFile(file, join(copy, 'unpinned.ts'))

  const copied = yield* sourceDigest(copy, paths)
  const after = { ...before, digest: yield* sourceDigest(source, paths) }

  return { before, copied, after }
})

test('the staged bytes must match both snapshots even when the dirty paths are unchanged', async () => {
  const { before, copied, after } = await fixture.pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(verifiedSource(after, copied, after)).toMatchObject({
    commit: 'first',
    changed: ['unpinned.ts'],
  })

  expect(() => verifiedSource(before, copied, before)).toThrow('Workspace changed')
  expect(() => verifiedSource(after, copied, before)).toThrow('Workspace changed')

  expect(() => verifiedSource(after, copied, { ...after, commit: 'second' })).toThrow(
    'Workspace changed',
  )
})
