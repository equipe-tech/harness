import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { Effect, FileSystem } from 'effect'

import { git } from './git-checkout.ts'
import { deleteSnapshotRefs, endRef, scopeRefs, snapshotScope } from './run-snapshot-refs.ts'
import {
  captureTurn,
  commitAll,
  initRepository,
  runWithFiles as run,
  snapshotProject,
  snapshotThread,
  turnChanges,
  writeFile,
} from './run-snapshot.fixture.ts'

const paths = (files: ReadonlyArray<{ readonly path: string }>) => files.map(({ path }) => path)

const treeFiles = (cwd: string, ordinal: number) =>
  Effect.map(
    git(cwd, ['ls-tree', '-r', '--name-only', endRef(snapshotThread, ordinal)]),
    (listed) => listed.split('\n'),
  )

test('a capture leaves the index, HEAD, reflog, stash and files alone and runs no hook', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { root, project } = yield* snapshotProject
      const log = join(root, 'hooks.log')

      yield* writeFile(join(project, 'README.md'), '# stashed\n')

      yield* git(project, ['stash'])

      for (const hook of ['reference-transaction', 'post-index-change', 'post-commit']) {
        const path = join(project, '.git/hooks', hook)

        yield* writeFile(path, `#!/bin/sh\necho ${hook} >> '${log}'\n`)

        yield* fs.chmod(path, 0o755)
      }

      yield* writeFile(join(project, 'staged.txt'), 'staged\n')

      yield* git(project, ['add', 'staged.txt'])

      yield* writeFile(join(project, 'staged.txt'), 'edited after staging\n')

      yield* writeFile(join(project, 'untracked.txt'), 'untracked\n')

      yield* fs.remove(log, { force: true })

      const state = Effect.gen(function* () {
        return {
          index: Buffer.from(yield* fs.readFile(join(project, '.git/index'))).toString('hex'),
          head: yield* fs.readFileString(join(project, '.git/HEAD')),
          reflog: yield* fs.readFileString(join(project, '.git/logs/HEAD')),
          refs: yield* git(project, ['for-each-ref', 'refs/heads', 'refs/stash']),
          stash: yield* git(project, ['stash', 'list']),
          files: (yield* fs.readDirectory(project)).toSorted(),
        }
      })

      const before = yield* state

      yield* captureTurn(project, 0)

      expect(yield* state).toEqual(before)
      expect(yield* fs.exists(log)).toBe(false)
      expect(yield* treeFiles(project, 0)).toEqual(['README.md', 'staged.txt', 'untracked.txt'])

      expect(yield* git(project, ['show', `${endRef(snapshotThread, 0)}:staged.txt`])).toBe(
        'edited after staging',
      )
    }),
  ))

test('a turn shows its edited, added, deleted, renamed and binary files only', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { project } = yield* snapshotProject
      const renamed = 'renamed\tcafé.txt'

      yield* writeFile(join(project, '.gitignore'), 'ignored/\n')

      yield* writeFile(join(project, 'before.txt'), 'edited before the turn\n')

      yield* writeFile(join(project, 'deleted.txt'), 'delete me\n')

      yield* writeFile(join(project, 'old.txt'), 'before\none\ntwo\nthree\n')

      yield* captureTurn(project, 0)

      yield* fs.remove(join(project, 'deleted.txt'))

      yield* fs.rename(join(project, 'old.txt'), join(project, renamed))

      yield* writeFile(join(project, renamed), 'after\none\ntwo\nthree\n')

      yield* writeFile(join(project, 'README.md'), '# edited\n')

      yield* writeFile(join(project, 'added.txt'), 'first\nsecond\n')

      yield* writeFile(join(project, 'ignored/cache.txt'), 'cache\n')

      yield* writeFile(join(project, 'guide.pdf'), `%PDF-1.4\n${'1 0 obj\n'.repeat(900)}`)

      const { saved, files } = yield* turnChanges(project, 1)

      const shown = files.map(({ path, previousPath, state, additions, deletions }) => ({
        path,
        previousPath,
        state,
        additions,
        deletions,
      }))

      expect(shown.toSorted((a, b) => (a.path < b.path ? -1 : 1))).toEqual([
        {
          path: 'README.md',
          previousPath: undefined,
          state: 'Modified',
          additions: 1,
          deletions: 1,
        },
        { path: 'added.txt', previousPath: undefined, state: 'Added', additions: 2, deletions: 0 },
        {
          path: 'deleted.txt',
          previousPath: undefined,
          state: 'Deleted',
          additions: 0,
          deletions: 1,
        },
        { path: 'guide.pdf', previousPath: undefined, state: 'Added', additions: 0, deletions: 0 },
        { path: renamed, previousPath: 'old.txt', state: 'Renamed', additions: 1, deletions: 1 },
      ])

      expect(saved).toMatchObject([{ path: '', files: 5, additions: 4, deletions: 3 }])
    }),
  ))

test('a repository without commits is captured, and a folder without Git is unsupported', () =>
  run(
    Effect.gen(function* () {
      const { root } = yield* snapshotProject
      const unborn = join(root, 'unborn')
      const plain = join(root, 'plain')

      yield* initRepository(unborn)

      yield* writeFile(join(unborn, 'first.txt'), 'one\n')

      yield* captureTurn(unborn, 0)

      yield* writeFile(join(unborn, 'first.txt'), 'one\ntwo\n')

      const { files } = yield* turnChanges(unborn, 1)

      yield* writeFile(join(plain, 'note.txt'), 'note\n')

      const refused = yield* Effect.flip(captureTurn(plain, 0))

      expect(files).toMatchObject([{ path: 'first.txt', additions: 1, deletions: 0 }])
      expect(refused._tag).toBe('SnapshotUnsupported')
    }),
  ))

test('a nested repository without a commit does not stop a capture', () =>
  run(
    Effect.gen(function* () {
      const { project } = yield* snapshotProject

      yield* initRepository(join(project, 'scratch'))

      yield* writeFile(join(project, 'scratch/draft.txt'), 'draft\n')

      yield* writeFile(join(project, 'kept.txt'), 'kept\n')

      yield* captureTurn(project, 0)

      expect(yield* treeFiles(project, 0)).toEqual(['README.md', 'kept.txt'])
    }),
  ))

test('edits inside a submodule appear under its folder', () =>
  run(
    Effect.gen(function* () {
      const { root, project } = yield* snapshotProject
      const library = join(root, 'library')

      yield* initRepository(library)

      yield* writeFile(join(library, 'lib.txt'), 'lib\n')

      yield* commitAll(library, 'library')

      yield* git(project, [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        '--quiet',
        'add',
        library,
        'vendor',
      ])

      yield* commitAll(project, 'add vendor')

      yield* captureTurn(project, 0)

      yield* writeFile(join(project, 'vendor/lib.txt'), 'lib\nmore\n')

      const { files } = yield* turnChanges(project, 1)

      expect(files).toMatchObject([{ path: 'vendor/lib.txt', additions: 1, deletions: 0 }])
    }),
  ))

test('a kept index sees commits, new ignore rules, force-added and flagged files', () =>
  run(
    Effect.gen(function* () {
      const { project } = yield* snapshotProject

      yield* writeFile(join(project, '.gitignore'), '*.secret\n')

      yield* writeFile(join(project, 'build/out.txt'), 'out\n')

      yield* writeFile(join(project, 'pinned.txt'), 'pinned\n')

      yield* git(project, ['add', 'pinned.txt', '.gitignore'])

      yield* git(project, ['commit', '--quiet', '-m', 'pinned'])

      yield* captureTurn(project, 0)

      yield* captureTurn(project, 1)

      yield* git(project, ['update-index', '--assume-unchanged', 'pinned.txt'])

      yield* writeFile(join(project, 'pinned.txt'), 'edited behind the flag\n')

      yield* writeFile(join(project, '.gitignore'), '*.secret\nbuild/\n')

      yield* writeFile(join(project, 'forced.secret'), 'forced\n')

      yield* git(project, ['add', '-f', 'forced.secret'])

      yield* writeFile(join(project, 'committed.txt'), 'committed\n')

      yield* git(project, ['add', 'committed.txt'])

      yield* git(project, ['commit', '--quiet', '-m', 'during the turn', 'committed.txt'])

      const { files } = yield* turnChanges(project, 2)

      expect(paths(files).toSorted()).toEqual([
        '.gitignore',
        'build/out.txt',
        'committed.txt',
        'forced.secret',
        'pinned.txt',
      ])

      expect(yield* treeFiles(project, 2)).not.toContain('build/out.txt')
    }),
  ))

test('commits that the turn pulled stay out, and its own commits stay in', () =>
  run(
    Effect.gen(function* () {
      const { root, project } = yield* snapshotProject
      const remote = join(root, 'remote')
      const other = join(root, 'other')

      yield* git(root, ['clone', '--quiet', '--bare', project, remote])

      yield* git(project, ['remote', 'add', 'origin', remote])

      yield* git(project, ['fetch', '--quiet', 'origin'])

      yield* git(root, ['clone', '--quiet', remote, other])

      yield* git(other, ['config', 'user.email', 'other@example.com'])

      yield* git(other, ['config', 'user.name', 'Other'])

      yield* captureTurn(project, 0)

      yield* writeFile(join(other, 'theirs.txt'), 'theirs\n')

      yield* commitAll(other, 'theirs')

      yield* git(other, ['push', '--quiet', 'origin', 'main'])

      yield* git(project, ['pull', '--quiet', '--ff-only', 'origin', 'main'])

      yield* writeFile(join(project, 'ours.txt'), 'ours\n')

      yield* commitAll(project, 'ours')

      const { files } = yield* turnChanges(project, 1)

      expect(paths(files)).toEqual(['ours.txt'])
    }),
  ))

test('a branch switch during the turn does not count as its changes', () =>
  run(
    Effect.gen(function* () {
      const { project } = yield* snapshotProject

      yield* git(project, ['checkout', '--quiet', '-b', 'other'])

      yield* writeFile(join(project, 'other.txt'), 'other\n')

      yield* commitAll(project, 'other')

      yield* git(project, ['checkout', '--quiet', 'main'])

      yield* captureTurn(project, 0)

      yield* git(project, ['checkout', '--quiet', 'other'])

      yield* writeFile(join(project, 'README.md'), '# edited on other\n')

      const { files } = yield* turnChanges(project, 1)

      expect(paths(files)).toEqual(['README.md'])
    }),
  ))

test('new data over the limit is refused once the thread has a snapshot', () =>
  run(
    Effect.gen(function* () {
      const { project } = yield* snapshotProject

      yield* captureTurn(project, 0, 1024)

      yield* writeFile(
        join(project, 'large.txt'),
        Array.from({ length: 3000 }, () => crypto.randomUUID()).join('\n'),
      )

      const refused = yield* Effect.flip(captureTurn(project, 1, 1024))

      expect(refused._tag).toBe('SnapshotTooLarge')

      expect(yield* scopeRefs(project, snapshotScope(snapshotThread))).toEqual([
        endRef(snapshotThread, 0),
      ])
    }),
  ))

test('deleting the refs of a thread keeps those of another', () =>
  run(
    Effect.gen(function* () {
      const { project } = yield* snapshotProject

      yield* captureTurn(project, 0)

      yield* git(project, ['update-ref', 'refs/harness/checkpoints/other/ordinal/1', 'HEAD'])

      yield* deleteSnapshotRefs(project, yield* scopeRefs(project, snapshotScope(snapshotThread)))

      expect(yield* git(project, ['for-each-ref', '--format=%(refname)', 'refs/harness'])).toBe(
        'refs/harness/checkpoints/other/ordinal/1',
      )
    }),
  ))
