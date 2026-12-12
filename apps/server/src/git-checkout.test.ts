import { expect, test } from 'bun:test'
import { basename, join } from 'node:path'

import { InputId } from '@harness/contracts/ids'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import { Effect, FileSystem } from 'effect'

import { git, localBranches, readCheckout } from './git-checkout.ts'
import { run } from './scenario.test-utils.ts'
import { namedCheckout } from './thread-naming.ts'
import type { ProjectNameSuggestion } from './thread-naming.ts'
import { allocateWorktree } from './worktree-allocation.ts'

const commit = ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.com', 'commit']

const seedRepository = (project: string) =>
  git(project, ['init', '--quiet', '--initial-branch=main']).pipe(
    Effect.andThen(git(project, [...commit, '--allow-empty', '-m', 'Seed'])),
  )

test('reports the exact checkout root when its name ends in whitespace', async () => {
  const root = await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
      const project = join(directory, 'project ')

      yield* fs.makeDirectory(project)

      yield* seedRepository(project)

      return basename(yield* git(project, ['rev-parse', '--show-toplevel']))
    }),
  )

  expect(root).toBe('project ')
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
        base: 'release',
        branches: ['main', 'release'],
        semanticName: null,
        messageSlug: 'review',
        fallback: 'harness/review',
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

      yield* fs.makeDirectory(join(root, 'fix-login-form-2'))

      yield* fs.makeDirectory(join(root, 'release-login-v2'))

      const suggested: Array<Pick<Parameters<ProjectNameSuggestion>[1], 'kind' | 'account'>> = []

      const place = Effect.fnUntraced(function* (
        checkout: CreateThread['checkout'],
        suggestion: string | null,
      ) {
        const chosen = yield* namedCheckout(
          {
            inputId: InputId.make('first-input'),
            checkout,
            project,
            text: 'Recover access\nKeep the form',
            model: 'stub',
            account: 'selected-account',
            thinking: 'low',
            speed: 'standard',
          },
          (_project, { kind, account }) => {
            suggested.push({ kind, account })

            return Effect.succeed(suggestion)
          },
        )

        if (chosen._tag !== 'NewWorktree') {
          return
        }

        const { path } = yield* allocateWorktree({
          ...chosen,
          project,
          root,
          branches: yield* localBranches(project),
          reserved: () => Effect.succeed(false),
        })

        return { path: basename(path), branch: (yield* readCheckout(path)).branch }
      })

      const checkout = { _tag: 'NewWorktree', base: 'main' } as const
      const manual = yield* place({ ...checkout, name: 'Release/login.v2' }, null)

      const conflicts = yield* Effect.forEach(['fix/login-form', 'fix', 'feat/account'], (name) =>
        place({ ...checkout, name }, null).pipe(
          Effect.flip,
          Effect.map((error) => error._tag),
        ),
      )

      const semantic = yield* place(checkout, 'fix/login-form')
      const namespaceFallback = yield* place(checkout, 'feat/login-form')
      const fallback = yield* place(checkout, null)

      return { manual, conflicts, semantic, namespaceFallback, fallback, suggested }
    }),
  )

  expect(result).toEqual({
    manual: { path: 'release-login-v2-2', branch: 'Release/login.v2' },
    conflicts: ['BranchNameConflict', 'BranchNameConflict', 'BranchNameConflict'],
    semantic: { path: 'fix-login-form-3', branch: 'fix/login-form-3' },
    namespaceFallback: { path: 'recover-access', branch: 'harness/f1f7eee744cf' },
    fallback: { path: 'recover-access-2', branch: 'harness/f1f7eee744cf-2' },
    suggested: [
      { kind: 'branch', account: 'selected-account' },
      { kind: 'branch', account: 'selected-account' },
      { kind: 'branch', account: 'selected-account' },
    ],
  })
})
