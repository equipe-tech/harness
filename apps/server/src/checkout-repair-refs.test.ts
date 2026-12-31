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

test('follows named detached checkouts back to a branch, and refuses a HEAD that the log does not explain', async () => {
  await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const project = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
      const path = join(project, 'worktree')

      yield* git(project, ['init', '--quiet', '--initial-branch=main'])

      yield* git(project, [...commit, '--allow-empty', '-m', 'Seed'])

      const seed = yield* git(project, ['rev-parse', 'HEAD'])

      yield* git(project, ['tag', 'v1'])

      yield* git(project, ['tag', 'same'])

      yield* git(project, ['worktree', 'add', '-b', 'first', path])

      yield* git(path, [...commit, '--allow-empty', '-m', 'Advance'])

      yield* git(path, ['branch', 'same'])

      const common = yield* repository(fs, project)
      const saved = { project, branch: 'first', head: yield* git(path, ['rev-parse', 'HEAD']) }

      const inspect = Effect.gen(function* () {
        const current = yield* linkedHead(fs, common, path)
        const confirmed = yield* confirmedCheckout(fs, common, current, saved, undefined)

        return { branch: current.branch, seed: current.head === seed, confirmed }
      })

      const after = (...args: ReadonlyArray<string>) => Effect.andThen(git(path, args), inspect)

      const atSeed = { branch: null, seed: true, confirmed: true }
      const onSame = { branch: 'same', seed: false, confirmed: true }

      expect(yield* after('switch', '--detach', seed)).toEqual(atSeed)

      expect(yield* after('switch', 'same')).toEqual(onSame)

      expect(yield* after('checkout', 'refs/tags/same')).toEqual(atSeed)

      expect(yield* after('checkout', 'same')).toEqual(onSame)

      expect(yield* after('checkout', '--detach', 'same')).toEqual({ ...onSame, branch: null })

      expect(yield* after('checkout', ':/Seed')).toEqual(atSeed)

      yield* git(path, ['switch', 'first'])

      expect(yield* after(...commit, '--allow-empty', '-m', 'Continue')).toEqual({
        branch: 'first',
        seed: false,
        confirmed: true,
      })

      expect(yield* after('checkout', 'v1')).toEqual(atSeed)

      const { admin } = yield* linkedHead(fs, common, path)
      const head = join(admin, 'HEAD')

      yield* fs.writeFileString(head, 'ref: refs/heads/main\n')

      expect(yield* inspect).toEqual({ branch: 'main', seed: true, confirmed: false })

      yield* fs.writeFileString(head, `${saved.head}\n`)

      expect(yield* inspect).toEqual({ branch: null, seed: false, confirmed: false })
    }),
  )
})
