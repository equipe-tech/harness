import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { Effect, FileSystem } from 'effect'

import { readCheckoutSnapshot } from './checkout-changes.ts'
import { git } from './git-checkout.ts'
import { commit, push, repository } from './pull-request.fixture.ts'
import { run } from './scenario.test-utils.ts'

const readCheckoutChanges = (cwd: string) =>
  readCheckoutSnapshot(cwd).pipe(Effect.map((snapshot) => snapshot?.changes ?? null))

test('reports renamed, conflicted, deleted and untracked paths with their line counts', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-changes-' })
      const cwd = yield* repository(join(root, 'project'))
      const write = (name: string, text: string) => fs.writeFileString(join(cwd, name), text)

      yield* write('old name.txt', 'one\ntwo\nthree\n')

      yield* write('gone.txt', 'bye\n')

      yield* write('both.txt', 'base\n')

      yield* git(cwd, ['add', '.'])

      yield* commit(cwd, 'files')

      yield* git(cwd, ['switch', '--quiet', '-c', 'feat/side'])

      yield* write('both.txt', 'side\n')

      yield* git(cwd, ['commit', '--quiet', '-am', 'side'])

      yield* git(cwd, ['switch', '--quiet', 'main'])

      yield* write('both.txt', 'main\n')

      yield* git(cwd, ['commit', '--quiet', '-am', 'main'])

      yield* push(cwd, 'main')

      yield* git(cwd, ['merge', '--quiet', 'feat/side']).pipe(Effect.ignore)

      yield* git(cwd, ['mv', 'old name.txt', 'nova ação.txt'])

      yield* git(cwd, ['rm', '--quiet', 'gone.txt'])

      yield* write('"quoted".txt', 'x\n')

      const changes = yield* readCheckoutChanges(cwd)

      expect(changes?.files.toSorted((left, right) => left.path.localeCompare(right.path))).toEqual(
        [
          { path: '"quoted".txt', state: 'Untracked' },
          { path: 'both.txt', state: 'Conflicted' },
          { path: 'gone.txt', state: 'Deleted' },
          { path: 'nova ação.txt', state: 'Renamed' },
        ],
      )

      expect(changes).toMatchObject({ total: 4, published: true, ahead: 0, behind: 0 })

      expect(changes?.deletions).toBe(1)
    }),
  ))

test('leaves the index of the checkout untouched', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-changes-' })
      const cwd = yield* repository(join(root, 'project'))
      const file = join(cwd, 'tracked.txt')

      yield* fs.writeFileString(file, 'same\n')

      yield* git(cwd, ['add', '.'])

      yield* commit(cwd, 'tracked')

      yield* fs.utimes(file, new Date(0), new Date(0))

      const index = fs
        .stat(join(cwd, '.git', 'index'))
        .pipe(Effect.map(({ ino, mtime }) => ({ ino, mtime })))

      const before = yield* index

      yield* readCheckoutChanges(cwd)

      expect(yield* index).toEqual(before)
    }),
  ))

test('reads unpublished, ahead, unborn, detached and non-git checkouts', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-changes-' })
      const cwd = yield* repository(join(root, 'project'))
      const unborn = join(root, 'unborn')
      const plain = join(root, 'plain')

      yield* commit(cwd, 'unpushed')

      const ahead = yield* readCheckoutChanges(cwd)

      yield* git(cwd, ['switch', '--quiet', '--detach'])

      const detached = yield* readCheckoutChanges(cwd)

      yield* git(cwd, ['switch', '--quiet', '-c', 'feat/new'])

      const unpublished = yield* readCheckoutChanges(cwd)
      const alone = join(root, 'alone')

      yield* git(root, ['init', '--quiet', alone])

      yield* git(alone, ['config', 'user.email', 'fixture@example.com'])

      yield* git(alone, ['config', 'user.name', 'Fixture'])

      yield* git(alone, ['config', 'commit.gpgsign', 'false'])

      yield* commit(alone, 'first')

      yield* git(root, ['init', '--quiet', unborn])

      yield* fs.writeFileString(join(unborn, 'first.txt'), 'a\nb\n')

      yield* git(unborn, ['add', 'first.txt'])

      yield* fs.makeDirectory(plain)

      expect([ahead, detached, unpublished]).toMatchObject([
        { published: true, ahead: 1, behind: 0 },
        { published: false, ahead: 0, behind: 0 },
        { published: false, ahead: 1, behind: 0 },
      ])

      expect(yield* readCheckoutChanges(alone)).toMatchObject({ published: false, ahead: 0 })

      expect(yield* readCheckoutChanges(unborn)).toEqual({
        commit: null,
        files: [{ path: 'first.txt', state: 'Added' }],
        total: 1,
        additions: 2,
        deletions: 0,
        published: false,
        ahead: 0,
        behind: 0,
      })

      expect(yield* readCheckoutChanges(plain)).toBeNull()
    }),
  ))

test('counts a branch as published only by the ref of the remote that it pushes to', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-changes-' })
      const cwd = yield* repository(join(root, 'project'))

      yield* git(cwd, ['switch', '--quiet', '-c', 'feat/topic'])

      yield* commit(cwd, 'topic')

      yield* push(cwd, 'feat/topic')

      yield* git(cwd, ['remote', 'add', 'fork', 'https://github.com/forker/widgets.git'])

      yield* git(cwd, ['config', 'remote.pushDefault', 'fork'])

      expect(yield* readCheckoutChanges(cwd)).toMatchObject({
        published: false,
        ahead: 1,
        behind: 0,
      })

      yield* git(cwd, ['update-ref', 'refs/remotes/fork/feat/topic', 'HEAD'])

      expect(yield* readCheckoutChanges(cwd)).toMatchObject({
        published: true,
        ahead: 0,
        behind: 0,
      })
    }),
  ))
