import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { Effect, FileSystem, Result } from 'effect'

import { messageFileHandle } from './message-file-handle.ts'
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

      const pinned = yield* messageFileHandle(target)

      yield* fs.rename(parent, join(root, 'moved'))

      yield* fs.symlink(outside, parent)

      const replaced = yield* Effect.result(messageFileHandle(target))

      return {
        refused: Result.isFailure(replaced),
        content: yield* Effect.promise(() => pinned.readFile('utf8')),
      }
    }),
  )

  expect(result).toEqual({ refused: true, content: 'original' })
})
