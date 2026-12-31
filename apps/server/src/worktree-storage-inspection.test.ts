import { expect, test } from 'bun:test'

import { Deferred, Effect, Fiber, Option } from 'effect'

import { git } from './git-checkout.ts'
import { branchScenario } from './retired-branch.fixture.ts'
import { run } from './scenario.test-utils.ts'
import { archivedCheckout } from './worktree-storage-inspection.ts'

const kept = { _tag: 'Kept', reason: 'Unavailable' }

test.each([
  [1, 1, 'Removed'],
  [3, 1, 'Kept'],
  [1, 3, 'Kept'],
] as const)(
  'an archive at time 2 without an identity, checkout from %i and registration from %i: %s',
  async (checkout, registration, outcome) => {
    await run(
      Effect.gen(function* () {
        const { fs, path, thread, catalog, reclaim } = yield* branchScenario((files) => ({
          lstat: (target) =>
            files.lstat(target).pipe(
              Effect.map((info) => ({
                ...info,
                birthtime: Option.some(
                  new Date(target.includes('/.git/worktrees/') ? registration : checkout),
                ),
              })),
            ),
        }))

        yield* catalog.archives.archive(thread.id, 2)

        expect((yield* reclaim.reclaim(thread))._tag).toBe(outcome)
        expect(yield* fs.exists(path)).toBe(outcome === 'Kept')
      }),
    )
  },
)

test('an older checkout moved to the archived path stays', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, path, thread, place, catalog, reclaim } = yield* branchScenario()
      const other = yield* place('other', 'main~0')

      yield* git(project, ['worktree', 'remove', path])

      yield* git(project, ['worktree', 'move', other.cwd, path])

      yield* catalog.archives.archive(thread.id, Date.now() + 60_000)

      expect(yield* reclaim.reclaim(thread)).toMatchObject(kept)
      expect(yield* fs.exists(path)).toBe(true)
    }),
  )
})

test('an archive that could not read the checkout never takes a later one', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, path, thread, catalog, reclaim } = yield* branchScenario()

      yield* git(project, ['worktree', 'move', path, `${path}-away`])

      const identity = yield* archivedCheckout(fs, thread)

      yield* catalog.archives.archive(thread.id, Date.now() + 60_000, identity)

      yield* git(project, ['worktree', 'move', `${path}-away`, path])

      expect(yield* reclaim.reclaim(thread)).toMatchObject(kept)
      expect(yield* fs.exists(path)).toBe(true)
    }),
  )
})

test('other worktree changes go ahead while a slow checkout is inspected', async () => {
  await run(
    Effect.gen(function* () {
      const inspecting = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let slow = ''

      const { fs, path, catalog, reclaim, thread } = yield* branchScenario((files) => ({
        lstat: (target) =>
          target === slow
            ? Deferred.succeed(inspecting, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(files.lstat(target)),
              )
            : files.lstat(target),
      }))

      yield* catalog.archives.archive(thread.id, 1, yield* archivedCheckout(fs, thread))

      slow = yield* fs.realPath(path)

      const cleanup = yield* Effect.forkChild(reclaim.reclaim(thread))

      yield* Deferred.await(inspecting)

      yield* reclaim.exclusive(Effect.void).pipe(Effect.timeout('5 seconds'))

      yield* Deferred.succeed(release, undefined)

      expect(yield* Fiber.join(cleanup)).toMatchObject({ _tag: 'Removed' })
      expect(yield* fs.exists(path)).toBe(false)
      expect(yield* reclaim.reclaim(thread)).toEqual({ _tag: 'None' })
    }),
  )
})
