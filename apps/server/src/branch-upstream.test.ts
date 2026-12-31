import { expect, test } from 'bun:test'

import { Effect, FileSystem } from 'effect'

import { restoreUpstream, upstreamSettings, writeUpstream } from './branch-upstream.ts'
import { git } from './git-checkout.ts'
import { run } from './scenario.test-utils.ts'

test('replaces every earlier upstream value of a branch and restores them all', async () => {
  await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const project = yield* fs.makeTempDirectoryScoped()

      const values = Effect.all([
        git(project, ['config', '--get-all', 'branch.fix.remote']),
        git(project, ['config', '--get-all', 'branch.fix.merge']),
      ])

      yield* git(project, ['init', '--quiet'])

      yield* git(project, ['config', '--add', 'branch.fix.remote', 'fork'])

      yield* git(project, ['config', '--add', 'branch.fix.remote', 'backup'])

      yield* git(project, ['config', '--add', 'branch.fix.merge', 'refs/heads/earlier'])

      yield* git(project, ['config', '--add', 'branch.fix.merge', 'refs/heads/later'])

      const settings = yield* upstreamSettings(project, 'fix', 'origin')

      yield* writeUpstream(project, settings)

      expect(yield* values).toEqual(['origin', 'refs/heads/fix'])

      yield* restoreUpstream(project, settings)

      expect(yield* values).toEqual(['fork\nbackup', 'refs/heads/earlier\nrefs/heads/later'])
    }),
  )
})
