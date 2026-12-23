import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { Effect } from 'effect'

import { git } from './git-checkout.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { backupChanges } from './worktree-backup-files.ts'
import { snapshotStore } from './worktree-backup.fixture.ts'
import { backupBase, saveBackup } from './worktree-backup.ts'
import { commit } from './worktree-placement.fixture.ts'

const checkout = Effect.gen(function* () {
  const { fs, directory, cwd: project } = yield* threadProject
  const path = join(directory, 'worktrees', 'detached')

  yield* git(project, ['init', '-q', '--initial-branch=main'])

  yield* git(project, [...commit, '--allow-empty', '-qm', 'Initial'])

  yield* git(project, ['worktree', 'add', '-q', '--detach', path])

  const real = yield* fs.realPath(path)
  const draft = join(real, 'draft')

  yield* fs.writeFileString(draft, 'saved')

  const save = Effect.gen(function* () {
    const head = yield* git(real, ['rev-parse', 'HEAD'])
    const changes = yield* backupChanges(fs, real, head, '?? draft\0')

    return yield* saveBackup(fs, path, { real, head, changes })
  })

  return { fs, project, path, draft, save }
})

test('a write through an open draft handle remains recoverable after worktree removal', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, path, draft, save } = yield* checkout
      const editor = yield* fs.open(draft, { flag: 'a' })
      const backup = yield* save

      yield* backup.revert

      yield* git(project, ['worktree', 'remove', path])

      yield* editor.writeAll(new TextEncoder().encode(' later'))

      const repo = yield* snapshotStore(fs, path)
      const entries = yield* fs.readDirectory(repo)
      const originals = entries.filter((name) => name.startsWith('original-'))

      expect(yield* git(repo, ['show', backup.ref + ':draft'])).toBe('saved')

      expect(
        yield* Effect.forEach(originals, (name) => fs.readFileString(join(repo, name, 'draft'))),
      ).toEqual(['saved later'])
    }),
  )
})

test('a pruned detached base returns without copying the draft or creating project refs', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, path, save } = yield* checkout

      yield* git(path, [...commit, '--allow-empty', '-qm', 'Detached'])

      const head = yield* git(path, ['rev-parse', 'HEAD'])
      const refs = yield* git(project, ['show-ref'])
      const backup = yield* save
      const repo = yield* snapshotStore(fs, path)
      const blob = yield* git(repo, ['rev-parse', backup.ref + ':draft'])

      yield* backup.revert

      yield* git(project, ['worktree', 'remove', path])

      yield* git(project, ['prune', '--expire=now'])

      expect(yield* Effect.isSuccess(git(project, ['cat-file', '-e', head]))).toBe(false)
      expect(yield* backupBase(fs, project, path, backup.ref)).toBe(head)
      expect(yield* git(project, ['cat-file', '-t', head])).toBe('commit')
      expect(yield* git(project, ['show-ref'])).toBe(refs)
      expect(yield* Effect.isSuccess(git(project, ['cat-file', '-e', blob]))).toBe(false)
    }),
  )
})

test('a snapshot store opened to other users no longer authorizes reclaim or restore', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, path, save } = yield* checkout
      const backup = yield* save
      const repo = yield* snapshotStore(fs, path)

      yield* fs.chmod(repo, 0o755)

      expect((yield* Effect.flip(backup.verify))._tag).toBe('UntrustedServerFile')

      expect((yield* Effect.flip(backupBase(fs, project, path, backup.ref)))._tag).toBe(
        'UntrustedServerFile',
      )
    }),
  )
})
