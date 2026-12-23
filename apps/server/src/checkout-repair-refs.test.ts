import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { Effect, FileSystem } from 'effect'

import { linkedHead, repository } from './checkout-repair-path.ts'
import { confirmedCheckout } from './checkout-repair-refs.ts'
import { git } from './git-checkout.ts'
import { run } from './scenario.test-utils.ts'
import { commit } from './worktree-placement.fixture.ts'

test('checks every switch and commit between a saved branch and the renamed checkout', async () => {
  await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const project = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
      const path = join(project, 'worktree')

      yield* git(project, ['init', '--quiet', '--initial-branch=main'])

      yield* git(project, [...commit, '--allow-empty', '-m', 'Seed'])

      yield* git(project, ['worktree', 'add', '-b', 'first', path])

      const common = yield* repository(fs, project)
      const saved = { project, branch: 'first', head: yield* git(path, ['rev-parse', 'HEAD']) }

      yield* git(path, ['switch', '-c', 'second'])

      yield* git(path, [...commit, '--allow-empty', '-m', 'Advance'])

      yield* git(path, ['switch', '-c', 'third'])

      yield* git(path, ['branch', '-m', 'last'])

      const current = yield* linkedHead(fs, common, path)
      const confirm = confirmedCheckout(fs, common, current, saved, undefined)
      const file = join(current.admin, 'logs', 'HEAD')
      const log = yield* fs.readFileString(file)

      expect(yield* confirm).toBe(true)

      yield* fs.writeFileString(file, log.replace('from second to third', 'from other to third'))

      expect(yield* confirm).toBe(false)

      yield* fs.writeFileString(file, log.replace(/^.*\tcommit: Advance\n/mu, ''))

      expect(yield* confirm).toBe(false)
    }),
  )
})
