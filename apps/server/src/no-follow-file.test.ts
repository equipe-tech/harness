import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { Effect, FileSystem, Result } from 'effect'

import { checkoutMetadata, openNoFollow, readFilePrefix } from './no-follow-file.ts'
import { run } from './scenario.test-utils.ts'

test('rejects a parent replaced by a symlink at open and keeps a previous handle pinned', async () => {
  const result = await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
      const parent = join(root, 'folder')
      const outside = join(root, 'outside')
      const target = join(parent, 'report.txt')

      yield* fs.makeDirectory(parent)

      yield* fs.makeDirectory(outside)

      yield* fs.writeFileString(target, 'original')

      yield* fs.writeFileString(join(outside, 'report.txt'), 'other')

      const pinned = yield* openNoFollow(target)

      yield* fs.rename(parent, join(root, 'moved'))

      yield* fs.symlink(outside, parent)

      const replaced = yield* Effect.result(openNoFollow(target))
      const metadata = yield* Effect.result(checkoutMetadata(root, 'folder/report.txt'))

      return {
        refused: Result.isFailure(replaced),
        outside: Result.isFailure(metadata),
        content: yield* Effect.promise(() => pinned.readFile('utf8')),
      }
    }),
  )

  expect(result).toEqual({ refused: true, outside: true, content: 'original' })
})

test('stops at the byte limit even across short reads', async () => {
  let delivered = 0

  const bytes = await run(
    readFilePrefix(
      {
        read: (buffer) => {
          const bytesRead = Math.min(buffer.length, 4096)

          delivered += bytesRead

          return Promise.resolve({ bytesRead })
        },
      },
      65_537,
    ),
  )

  expect(delivered).toBe(65_537)
  expect(bytes).toHaveLength(65_537)
})
