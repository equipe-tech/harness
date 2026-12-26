import { expect, test } from 'bun:test'
import { basename, join } from 'node:path'

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, FileSystem } from 'effect'

import {
  branchFiles,
  git,
  inspectWorktree,
  localBranches,
  readCheckout,
  removeWorktree,
} from './git-checkout.ts'
import { startCommit } from './remote-base.ts'
import { run } from './scenario.test-utils.ts'
import { allocateWorktree } from './worktree-allocation.ts'
import { breakFileMonitor, commit } from './worktree-placement.fixture.ts'

const seedRepository = (project: string) =>
  git(project, ['init', '--quiet', '--initial-branch=main']).pipe(
    Effect.andThen(git(project, [...commit, '--allow-empty', '-m', 'Seed'])),
  )

test('branch listings follow subtree replacements and their removal without a new commit', async () => {
  const listings = await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const project = yield* fs.makeTempDirectoryScoped()

      yield* seedRepository(project)

      yield* fs.makeDirectory(join(project, 'src'))

      yield* fs.writeFileString(join(project, 'src', 'old.ts'), '')

      yield* git(project, ['add', 'src'])

      yield* git(project, [...commit, '-m', 'Add subtree'])

      const subtree = yield* git(project, ['rev-parse', 'HEAD:src'])
      const original = yield* branchFiles(project, 'main')

      yield* git(project, ['replace', subtree, 'HEAD~1^{tree}'])

      const replaced = yield* branchFiles(project, 'main')

      yield* git(project, ['replace', '-d', subtree])

      return { original, replaced, restored: yield* branchFiles(project, 'main') }
    }),
  )

  expect(listings).toEqual({ original: ['src/old.ts'], replaced: [], restored: ['src/old.ts'] })
})

test('starts a worktree at the selected local branch tip when an older tag has the same name', async () => {
  const hasBranchFile = await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const project = yield* fs.makeTempDirectoryScoped()
      const root = yield* fs.makeTempDirectoryScoped()

      yield* seedRepository(project)

      yield* git(project, ['tag', 'release'])

      yield* git(project, ['switch', '-c', 'release'])

      yield* fs.writeFileString(join(project, 'release.txt'), 'Ready')

      yield* git(project, ['add', 'release.txt'])

      yield* git(project, [...commit, '-m', 'Prepare release'])

      yield* git(project, ['switch', 'main'])

      const { path } = yield* allocateWorktree({
        project,
        root,
        start: startCommit(
          project,
          { _tag: 'NewWorktree', base: 'release' },
          Effect.succeedNone,
          () => new WorkspaceError({ reason: 'BranchMissing' }),
        ),
        branches: ['main', 'release'],
        automaticName: 'harness/review',
        reserved: () => Effect.succeed(false),
      })

      return yield* fs.exists(join(path, 'release.txt'))
    }),
  )

  expect(hasBranchFile).toBe(true)
})

test('keeps explicit refs exact and resolves automatic ref and directory collisions separately', async () => {
  const result = await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const project = yield* fs.makeTempDirectoryScoped()
      const root = yield* fs.makeTempDirectoryScoped()

      yield* seedRepository(project)

      yield* git(project, ['branch', 'fix/login-form'])

      yield* git(project, ['branch', 'feat'])

      yield* git(project, ['branch', 'harness/review'])

      yield* fs.makeDirectory(join(root, 'release-login-v2'))

      const place = Effect.fnUntraced(function* (choice: { readonly name?: string }) {
        const { path } = yield* allocateWorktree({
          ...choice,
          start: git(project, ['rev-parse', 'main']),
          automaticName: 'harness/review',
          project,
          root,
          branches: yield* localBranches(project),
          reserved: (path) => Effect.succeed(choice.name === undefined && path.endsWith('-2')),
        })

        return { path: basename(path), branch: (yield* readCheckout(path)).branch }
      })

      const manual = yield* place({ name: 'Release/login.v2' })

      const conflicts = yield* Effect.forEach(['fix/login-form', 'fix', 'feat/account'], (name) =>
        place({ name }).pipe(
          Effect.flip,
          Effect.map((error) => error._tag),
        ),
      )

      return { manual, conflicts, automatic: yield* place({}) }
    }),
  )

  expect(result).toEqual({
    manual: { path: 'release-login-v2-2', branch: 'Release/login.v2' },
    conflicts: ['BranchNameConflict', 'BranchNameConflict', 'BranchNameConflict'],
    automatic: { path: expect.stringMatching(/^[a-f0-9-]{36}-3$/u), branch: 'harness/review-3' },
  })
})

test('sees an uncommitted edit that a stale file monitor does not report', async () => {
  await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
      const project = join(root, 'project')
      const path = join(root, 'worktree')

      yield* fs.makeDirectory(project)

      yield* seedRepository(project)

      yield* fs.writeFileString(join(project, 'notes.txt'), 'saved')

      yield* git(project, ['add', 'notes.txt'])

      yield* git(project, [...commit, '-m', 'Add notes'])

      yield* git(project, ['worktree', 'add', '--detach', path])

      yield* breakFileMonitor(project, path)

      yield* fs.writeFileString(join(path, 'notes.txt'), 'only copy of this edit')

      expect(yield* git(path, ['status', '--porcelain'])).toBe('')

      const index = yield* git(path, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])
      const before = yield* fs.readFile(index)

      expect(yield* inspectWorktree(project, path)).toMatchObject({
        losses: ['UncommittedChanges'],
      })

      expect(yield* fs.readFile(index)).toEqual(before)

      expect((yield* Effect.flip(removeWorktree(project, path, false)))._tag).toBe('GitFailure')
      expect(yield* fs.readFileString(join(path, 'notes.txt'))).toBe('only copy of this edit')
    }),
  )
})
