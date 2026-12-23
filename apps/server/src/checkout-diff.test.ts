import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { Effect, FileSystem } from 'effect'

import { readCheckoutDiff } from './checkout-diff.ts'
import { git } from './git-checkout.ts'
import { commit, repository } from './pull-request.fixture.ts'
import { run } from './scenario.test-utils.ts'

test('compares committed, local and untracked work with the default branch', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-diff-' })
      const cwd = yield* repository(join(root, 'project'))
      const write = (name: string, text: string) => fs.writeFileString(join(cwd, name), text)

      yield* write('link', 'file\n')

      yield* write('old name.txt', 'one\ntwo\nthree\n')

      yield* write('totais ação.ts', 'a\nb\n')

      yield* write('data.bin', '\0one')

      yield* git(cwd, ['add', '.'])

      yield* commit(cwd, 'files')

      yield* git(cwd, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])

      yield* git(cwd, ['switch', '--quiet', '-c', 'feat/totals'])

      yield* write('totais ação.ts', 'a\nc\n')

      yield* git(cwd, ['commit', '--quiet', '-am', 'change'])

      yield* git(cwd, ['mv', 'old name.txt', 'new name.txt'])

      yield* write('data.bin', '\0two')

      yield* fs.remove(join(cwd, 'link'))

      yield* fs.symlink('data.bin', join(cwd, 'link'))

      yield* write('draft.md', '--- title\n+++ body\n')

      const { base, files, total } = yield* readCheckoutDiff(cwd, 'origin', undefined)

      expect({ base, total }).toEqual({ base: 'main', total: 5 })

      const binary = { state: 'Modified', additions: 0, deletions: 0, patch: null } as const

      expect(files).toEqual([
        { path: 'data.bin', ...binary },
        { path: 'link', ...binary },
        { ...binary, path: 'new name.txt', previousPath: 'old name.txt', state: 'Renamed' },
        {
          path: 'totais ação.ts',
          state: 'Modified',
          additions: 1,
          deletions: 1,
          patch: '@@ -1,2 +1,2 @@\n a\n-b\n+c',
        },
        {
          path: 'draft.md',
          state: 'Added',
          additions: 2,
          deletions: 0,
          patch: '@@ -0,0 +1,2 @@\n+--- title\n++++ body',
        },
      ])
    }),
  ))
