import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { Effect, FileSystem, Redacted } from 'effect'

import { fetchCheckoutBranch, fetchSource } from './checkout-fetch.ts'
import { git } from './git-checkout.ts'
import { run } from './scenario.test-utils.ts'
import { commit } from './worktree-placement.fixture.ts'

test('fetch uses the reviewed endpoint after the remote and URL rewrites change', async () => {
  await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const project = yield* fs.makeTempDirectoryScoped()
      const reviewed = join(project, 'reviewed')

      yield* git(project, ['init', '--quiet', '--initial-branch=main'])

      yield* git(project, ['init', '--quiet', '--initial-branch=main', reviewed])

      yield* git(reviewed, [...commit, '--allow-empty', '-m', 'Reviewed'])

      const head = yield* git(reviewed, ['rev-parse', 'HEAD'])

      yield* git(project, ['config', `url.${reviewed}.insteadOf`, 'original:'])

      yield* git(project, ['remote', 'add', 'origin', 'original:'])

      const source = yield* fetchSource(project)

      if (!source) {
        return yield* Effect.die('Expected a fetch source')
      }

      expect(JSON.stringify(source)).not.toContain(reviewed)

      yield* git(project, ['remote', 'set-url', 'origin', project])

      yield* git(project, ['config', `url.${project}.insteadOf`, reviewed])

      yield* fetchCheckoutBranch(project, 'main', source)

      expect(yield* git(project, ['rev-parse', 'refs/remotes/origin/main'])).toBe(head)
    }),
  )
})

test('fetch follows a branch that was force-pushed after the last fetch', async () => {
  await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const project = yield* fs.makeTempDirectoryScoped()
      const upstream = join(project, 'upstream')

      yield* git(project, ['init', '--quiet', '--initial-branch=main'])

      yield* git(project, ['init', '--quiet', '--initial-branch=main', upstream])

      yield* git(upstream, [...commit, '--allow-empty', '-m', 'Original'])

      const source = { remote: 'origin', url: Redacted.make(upstream) }

      yield* fetchCheckoutBranch(project, 'main', source)

      yield* git(upstream, [...commit, '--amend', '--allow-empty', '-m', 'Rewritten'])

      const rewritten = yield* git(upstream, ['rev-parse', 'HEAD'])

      yield* fetchCheckoutBranch(project, 'main', source)

      expect(yield* git(project, ['rev-parse', 'refs/remotes/origin/main'])).toBe(rewritten)
    }),
  )
})
