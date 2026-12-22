import { expect, test } from 'bun:test'
import { join } from 'node:path'

import type { PullRequestLayer } from '@harness/contracts/pull-request'
import { Effect, FileSystem } from 'effect'

import { git } from './git-checkout.ts'
import { makeRestackReader } from './pull-request-restack.ts'
import { commit, pullRequest, push, repository } from './pull-request.fixture.ts'
import { run } from './scenario.test-utils.ts'

test('asks for a restack after a squash merge or a moved layer below, not after a merge commit', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-restack-' })
      const cwd = yield* repository(join(root, 'project'))

      yield* git(cwd, ['switch', '--quiet', '-c', 'feat/below'])

      const below = yield* commit(cwd, 'below')

      yield* git(cwd, ['switch', '--quiet', '-c', 'feat/top'])

      const head = yield* commit(cwd, 'top')

      yield* git(cwd, ['switch', '--quiet', 'feat/below'])

      const moved = yield* commit(cwd, 'below moves')

      yield* git(cwd, ['switch', '--quiet', 'main'])

      yield* commit(cwd, 'squashed below')

      yield* push(cwd, 'main')

      const restack = (state: PullRequestLayer['state'], commitId: string) => {
        const layer = pullRequest(1, 'feat/below', commitId, { state })
        const top = pullRequest(2, 'feat/top', head)

        return makeRestackReader()(
          { ...top, stack: { source: 'Native', base: 'main', position: 2, layers: [layer, top] } },
          { cwd, head, remote: 'origin' },
        )
      }

      expect(yield* restack('Merged', below)).toBe('BelowMerged')

      expect(yield* restack('Open', below)).toBeNull()

      expect(yield* restack('Open', moved)).toBe('BelowMoved')

      expect(yield* restack('Open', 'f'.repeat(40))).toBeNull()

      yield* git(cwd, ['merge', '--quiet', '--no-ff', '-m', 'merge below', below])

      yield* push(cwd, 'main')

      expect(yield* restack('Merged', below)).toBeNull()
    }),
  ))
