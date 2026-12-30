import { expect, test } from 'bun:test'
import { join, relative } from 'node:path'

import { Deferred, Effect, FileSystem, PlatformError } from 'effect'

import { git } from './git-checkout.ts'
import { run } from './scenario.test-utils.ts'
import { commit } from './worktree-placement.fixture.ts'
import { makeWorktreeRemoval } from './worktree-removal.ts'

const checkout = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
  const project = join(root, 'project')
  const worktrees = join(root, 'worktrees')
  const path = join(worktrees, 'task')

  yield* fs.makeDirectory(project)

  yield* git(project, ['init', '-q', '--initial-branch=main'])

  yield* git(project, [...commit, '-q', '--allow-empty', '-m', 'Initial'])

  yield* git(project, ['worktree', 'add', '-q', '-b', 'task', path])

  const registered = git(project, ['worktree', 'list', '--porcelain']).pipe(
    Effect.map((list) => list.includes(path)),
  )

  return { fs, project, worktrees, path, registered }
})

test('removes the checkout from Git before its files are deleted', () =>
  run(
    Effect.gen(function* () {
      const { fs, project, worktrees, path, registered } = yield* checkout
      const erasing = yield* Deferred.make<string>()
      const released = yield* Deferred.make<void>()

      const removal = yield* makeWorktreeRemoval({
        ...fs,
        remove: (target, options) =>
          Deferred.succeed(erasing, target).pipe(
            Effect.andThen(Deferred.await(released)),
            Effect.andThen(fs.remove(target, options)),
          ),
      })

      yield* fs.writeFileString(join(project, '.git', 'info', 'exclude'), 'cache\n')

      yield* fs.writeFileString(join(path, 'cache'), 'ignored')

      yield* removal.remove(project, path, false)

      expect(yield* fs.exists(path)).toBe(false)
      expect(yield* registered).toBe(false)

      expect(yield* fs.readFileString(join(yield* Deferred.await(erasing), 'cache'))).toBe(
        'ignored',
      )

      yield* git(project, ['worktree', 'add', '-q', path, 'task'])

      yield* Deferred.succeed(released, undefined)

      expect(yield* fs.exists(path)).toBe(true)
      expect(yield* fs.readDirectory(worktrees)).toContain('task')
    }),
  ))

test('puts a checkout with an unsaved file back where it was', () =>
  run(
    Effect.gen(function* () {
      const { fs, project, worktrees, path, registered } = yield* checkout
      const removal = yield* makeWorktreeRemoval(fs)

      yield* fs.writeFileString(join(path, 'draft'), 'only copy')

      expect((yield* Effect.flip(removal.remove(project, path, false)))._tag).toBe(
        'ChangedWorktree',
      )

      expect(yield* fs.readFileString(join(path, 'draft'))).toBe('only copy')
      expect(yield* registered).toBe(true)
      expect(yield* fs.readDirectory(worktrees)).toEqual(['task'])
    }),
  ))

test('erases what an earlier server left behind and nothing else', () =>
  run(
    Effect.gen(function* () {
      const { fs, worktrees } = yield* checkout
      const removal = yield* makeWorktreeRemoval(fs)

      yield* fs.makeDirectory(
        join(worktrees, '.harness-removed-0b4f7a52-6c1e-4d0f-9a55-2f6d3f1f7c11'),
      )

      yield* fs.makeDirectory(join(worktrees, '.harness-removed-notes'))

      const left = yield* removal.interrupted(new Set([worktrees, join(worktrees, 'missing')]))

      yield* Effect.forEach(left, removal.erase)

      expect((yield* fs.readDirectory(worktrees)).toSorted()).toEqual([
        '.harness-removed-notes',
        'task',
      ])
    }),
  ))

test.each(['absolute', 'relative'])(
  'puts back a checkout with %s links that a stopped server moved before Git removed it',
  (links) =>
    run(
      Effect.gen(function* () {
        const { fs, project, worktrees, path } = yield* checkout
        const removal = yield* makeWorktreeRemoval(fs)
        const admin = join(project, '.git', 'worktrees', 'task')

        yield* fs.writeFileString(join(path, 'draft'), 'only copy')

        if (links === 'relative') {
          yield* fs.writeFileString(
            join(path, '.git'),
            `gitdir: ${relative(path, admin)}
`,
          )

          yield* fs.writeFileString(
            join(admin, 'gitdir'),
            `${relative(admin, join(path, '.git'))}
`,
          )
        }

        yield* fs.rename(
          path,
          join(worktrees, '.harness-removed-0b4f7a52-6c1e-4d0f-9a55-2f6d3f1f7c11'),
        )

        expect(yield* removal.interrupted(new Set([worktrees]))).toEqual([])
        expect(yield* fs.readFileString(join(path, 'draft'))).toBe('only copy')
        expect(yield* git(path, ['status', '--porcelain'])).toBe('?? draft')
      }),
    ),
)

test('keeps a moved checkout whose links cannot be read', () =>
  run(
    Effect.gen(function* () {
      const { fs, worktrees, path } = yield* checkout
      const moved = join(worktrees, '.harness-removed-0b4f7a52-6c1e-4d0f-9a55-2f6d3f1f7c11')

      const removal = yield* makeWorktreeRemoval({
        ...fs,
        readFileString: (target) =>
          Effect.fail(
            PlatformError.systemError({
              _tag: 'PermissionDenied',
              module: 'FileSystem',
              method: 'readFileString',
              pathOrDescriptor: target,
            }),
          ),
      })

      yield* fs.rename(path, moved)

      expect(yield* removal.interrupted(new Set([worktrees]))).toEqual([])
      expect(yield* fs.exists(moved)).toBe(true)
    }),
  ))
