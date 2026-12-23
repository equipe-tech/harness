import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { Effect, Fiber, FileSystem } from 'effect'

import { git } from './git-checkout.ts'
import { readGit } from './git-read.ts'
import { pollUntil, run } from './scenario.test-utils.ts'

test('asks an abandoned git command to stop before it kills it', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-git-read-' })
      const ready = join(root, 'ready')
      const stopped = join(root, 'stopped')

      yield* git(root, ['init', '--quiet'])

      const held = [
        `trap 'kill $!; : > "${stopped}"; exit 0' TERM`,
        `tail -f /dev/null & : > "${ready}"`,
        'wait',
      ].join('; ')

      const reading = yield* readGit(root, ['-c', `alias.held=!${held}`, 'held']).pipe(
        Effect.forkScoped,
      )

      yield* pollUntil(fs.exists(ready), (exists) => exists)

      yield* Fiber.interrupt(reading)

      expect(yield* fs.exists(stopped)).toBe(true)
    }),
  ))
