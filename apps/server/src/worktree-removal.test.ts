import { expect, test } from 'bun:test'
import { join, relative } from 'node:path'

import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, FileSystem, Layer, PlatformError } from 'effect'

import { git } from './git-checkout.ts'
import { pollUntil, run } from './scenario.test-utils.ts'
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

  const catalog = yield* Layer.build(threadCatalogLayer(join(root, 'threads.sqlite')))
  const { removals } = yield* Effect.provide(ThreadCatalog, catalog)

  return { fs, project, worktrees, path, registered, removals }
})

test('removes the checkout from Git before its files are deleted', () =>
  run(
    Effect.gen(function* () {
      const { fs, project, worktrees, path, registered, removals } = yield* checkout
      const erasing = yield* Deferred.make<string>()
      const released = yield* Deferred.make<void>()

      const removal = yield* makeWorktreeRemoval(
        {
          ...fs,
          remove: (target, options) =>
            Deferred.succeed(erasing, target).pipe(
              Effect.andThen(Deferred.await(released)),
              Effect.andThen(fs.remove(target, options)),
            ),
        },
        removals,
      )

      yield* fs.writeFileString(join(project, '.git', 'info', 'exclude'), 'cache\n')

      yield* fs.writeFileString(join(path, 'cache'), 'ignored')

      yield* removal.remove(project, path, path, false)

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
      const { fs, project, worktrees, path, registered, removals } = yield* checkout
      const removal = yield* makeWorktreeRemoval(fs, removals)

      yield* fs.writeFileString(join(path, 'draft'), 'only copy')

      expect((yield* Effect.flip(removal.remove(project, path, path, false)))._tag).toBe(
        'ChangedWorktree',
      )

      expect(yield* fs.readFileString(join(path, 'draft'))).toBe('only copy')
      expect(yield* registered).toBe(true)
      expect(yield* fs.readDirectory(worktrees)).toEqual(['task'])
    }),
  ))

const cannotRename = (path: string) =>
  PlatformError.systemError({
    _tag: 'PermissionDenied',
    module: 'FileSystem',
    method: 'rename',
    pathOrDescriptor: path,
  })

const movedBeforeDeregistration = Effect.fnUntraced(function* ({
  fs,
  project,
  path,
  removals,
}: Effect.Success<typeof checkout>) {
  const removal = yield* makeWorktreeRemoval(
    {
      ...fs,
      rename: (from, to) =>
        fs.rename(from, to).pipe(Effect.andThen(Effect.fail(cannotRename(from)))),
    },
    removals,
  )

  yield* Effect.flip(removal.remove(project, path, path, false))

  const [move] = yield* removals.pending

  if (!move) {
    return yield* Effect.die('Expected a saved removal')
  }

  return move.detached
})

test('on restart only erases a recorded copy that was deregistered, not unrecorded directories', () =>
  run(
    Effect.gen(function* () {
      const { fs, project, worktrees, path, removals } = yield* checkout
      const stranger = join(worktrees, '.harness-removed-0b4f7a52-6c1e-4d0f-9a55-2f6d3f1f7c11')

      yield* fs.makeDirectory(stranger)

      yield* fs.writeFileString(join(stranger, 'draft'), 'only copy')

      yield* Effect.scoped(
        Effect.gen(function* () {
          const waiting = yield* Deferred.make<void>()

          const removal = yield* makeWorktreeRemoval(
            {
              ...fs,
              remove: () => Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)),
            },
            removals,
          )

          yield* removal.remove(project, path, path, false)

          yield* Deferred.await(waiting)
        }),
      )

      const removal = yield* makeWorktreeRemoval(fs, removals)

      yield* removal.interrupted()

      yield* pollUntil(removals.pending, (pending) => pending.length === 0)

      expect(yield* fs.readDirectory(worktrees)).toEqual([stranger.slice(worktrees.length + 1)])
      expect(yield* fs.readFileString(join(stranger, 'draft'))).toBe('only copy')
    }),
  ))

test.each(['absolute', 'relative'])(
  'puts back a recorded checkout with %s links before Git deregisters it',
  (links) =>
    run(
      Effect.gen(function* () {
        const fixture = yield* checkout
        const { fs, project, path, removals, registered } = fixture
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

        yield* movedBeforeDeregistration(fixture)

        const removal = yield* makeWorktreeRemoval(fs, removals)

        expect(yield* removal.interrupted()).toEqual(new Set())
        expect(yield* removals.pending).toEqual([])
        expect(yield* fs.readFileString(join(path, 'draft'))).toBe('only copy')
        expect(yield* registered).toBe(true)
      }),
    ),
)

test.each(['occupied', 'missing metadata', 'broken link', 'different directory'] as const)(
  'keeps an interrupted removal pending when it has %s',
  (problem) =>
    run(
      Effect.gen(function* () {
        const fixture = yield* checkout
        const { fs, project, path, removals } = fixture
        const detached = yield* movedBeforeDeregistration(fixture)
        const elsewhere = join(project, 'elsewhere')

        yield* fs.writeFileString(join(detached, 'draft'), 'only copy')

        const breakCheckout = {
          occupied: fs.makeDirectory(path),
          'missing metadata': fs.remove(join(detached, '.git')),
          'broken link': fs.writeFileString(
            join(project, '.git', 'worktrees', 'task', 'gitdir'),
            join(elsewhere, '.git'),
          ),
          'different directory': fs
            .rename(detached, elsewhere)
            .pipe(Effect.andThen(fs.copy(elsewhere, detached))),
        }

        yield* breakCheckout[problem]

        const removal = yield* makeWorktreeRemoval(fs, removals)

        expect(yield* removal.interrupted()).toEqual(new Set([path]))
        expect(yield* removals.pending).toHaveLength(1)
        expect(yield* fs.readFileString(join(detached, 'draft'))).toBe('only copy')
        expect(yield* fs.exists(join(elsewhere, 'draft'))).toBe(problem === 'different directory')
      }),
    ),
)
