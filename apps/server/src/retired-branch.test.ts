import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { Effect, Option } from 'effect'

import { git, readCheckout } from './git-checkout.ts'
import { commit, push } from './pull-request.fixture.ts'
import { branch, branchScenario } from './retired-branch.fixture.ts'
import { run } from './scenario.test-utils.ts'

test('archive removes the branch of a pull request and unarchive recreates it with its upstream', async () => {
  await run(
    Effect.gen(function* () {
      const { project, path, thread, link, archive, restore, branches, retired, reclaim, catalog } =
        yield* branchScenario()

      const head = yield* commit(path, 'work')

      yield* push(path, branch)

      yield* git(path, ['branch', '--quiet', '--set-upstream-to', `origin/${branch}`])

      yield* link(head)

      yield* git(project, ['update-ref', '-d', `refs/remotes/origin/${branch}`])

      expect((yield* archive())._tag).toBe('Removed')
      expect(yield* branches).toEqual(['main'])

      yield* restore()

      expect(yield* readCheckout(path)).toEqual({ git: true, branch })
      expect(yield* git(path, ['rev-parse', 'HEAD'])).toBe(head)
      expect(yield* git(project, ['config', `branch.${branch}.remote`])).toBe('origin')
      expect(yield* retired).toBe('')

      const saved = Option.getOrThrow(yield* catalog.find(thread.id))

      expect((yield* reclaim.recovery.inspect({ ...saved, id: thread.id })).failure).toBeNull()
    }),
  )
})

test('archive keeps a branch with commits that its pull request does not have', async () => {
  await run(
    Effect.gen(function* () {
      const { path, link, archive, branches } = yield* branchScenario()

      yield* link(yield* commit(path, 'published'))

      yield* commit(path, 'only here')

      expect((yield* archive())._tag).toBe('Removed')
      expect(yield* branches).toEqual([branch, 'main'])
    }),
  )
})

test('archive ignores a dismissed pull request and matches one pushed under another name', async () => {
  await run(
    Effect.gen(function* () {
      const { path, link, archive, restore, branches } = yield* branchScenario()
      const head = yield* commit(path, 'work')

      yield* link(head, 'fix/pushed', 1)

      yield* archive()

      expect(yield* branches).toEqual([branch, 'main'])

      yield* restore()

      yield* link(head, 'fix/pushed')

      yield* archive()

      expect(yield* branches).toEqual(['main'])
    }),
  )
})

test('manual cleanup keeps the branch while the policy is Keep', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, path, link, archive, reclaim, branches, retired } = yield* branchScenario()

      yield* link(yield* commit(path, 'work'))

      yield* reclaim.configure({ hours: 'Keep', snapshotChanges: false })

      yield* archive()

      const row = (yield* reclaim.storage).entries.find((entry) => entry.path === path)

      yield* reclaim.clean(Option.getOrThrow(Option.fromNullishOr(row)))

      expect(yield* fs.exists(path)).toBe(false)
      expect(yield* branches).toEqual([branch, 'main'])
      expect(yield* retired).toBe('')
    }),
  )
})

test.each(['main', 'saved'])(
  'unarchive detaches when another task took the branch name at the %s commit',
  async (place) => {
    await run(
      Effect.gen(function* () {
        const { project, path, link, archive, restore } = yield* branchScenario()
        const head = yield* commit(path, 'work')

        yield* link(head)

        yield* archive()

        yield* git(project, ['branch', branch, place === 'main' ? 'main' : head])

        const other = yield* git(project, ['rev-parse', branch])

        yield* restore()

        expect(yield* readCheckout(path)).toEqual({ git: true, branch: null })
        expect(yield* git(path, ['rev-parse', 'HEAD'])).toBe(head)
        expect(yield* git(project, ['rev-parse', branch])).toBe(other)
      }),
    )
  },
)

test.each(['fix', 'fix/login/again'])(
  'unarchive detaches when the branch %s blocks the name',
  async (blocker) => {
    await run(
      Effect.gen(function* () {
        const { project, path, link, archive, restore } = yield* branchScenario()
        const head = yield* commit(path, 'work')

        yield* link(head)

        yield* archive()

        yield* git(project, ['branch', blocker, 'main'])

        yield* restore()

        expect(yield* readCheckout(path)).toEqual({ git: true, branch: null })
        expect(yield* git(path, ['rev-parse', 'HEAD'])).toBe(head)
      }),
    )
  },
)

test('unarchive finishes a branch that an interrupted attempt left at its initial commit', async () => {
  await run(
    Effect.gen(function* () {
      const { project, path, link, archive, restore, catalog } = yield* branchScenario()
      const head = yield* commit(path, 'work')

      yield* link(head)

      yield* archive()

      const saved = Option.getOrThrow(yield* catalog.branches.find(path))
      const ref = `refs/heads/${branch}`

      yield* git(project, ['update-ref', '--create-reflog', '-m', saved.token, ref, saved.head])

      yield* restore()

      expect(yield* readCheckout(path)).toEqual({ git: true, branch })
      expect(yield* git(path, ['rev-parse', 'HEAD'])).toBe(head)
    }),
  )
})

test('a failed activation keeps the private ref until a retry succeeds', async () => {
  await run(
    Effect.gen(function* () {
      const { path, thread, link, archive, restore, reclaim, retired } = yield* branchScenario()
      const head = yield* commit(path, 'work')

      yield* link(head)

      yield* archive()

      const failure = yield* reclaim.restore(thread, Effect.fail('not activated')).pipe(Effect.flip)

      expect(failure).toBe('not activated')
      expect(yield* retired).toBe(`refs/harness/retired/${branch}/${head}`)

      yield* restore()

      expect(yield* retired).toBe('')
    }),
  )
})

test('a clean archive keeps a branch that the snapshot of another thread needs', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, path, merge, place, archive, restore, reclaim, branches } =
        yield* branchScenario()

      yield* commit(path, 'work')

      yield* merge(branch)

      yield* fs.writeFileString(join(path, 'draft'), 'unsaved')

      yield* reclaim.configure({ hours: 0, snapshotChanges: true })

      yield* archive()

      expect((yield* archive(yield* place('second', branch)))._tag).toBe('Removed')
      expect(yield* branches).toEqual([branch, 'main'])

      yield* restore()

      expect(yield* fs.readFileString(join(path, 'draft'))).toBe('unsaved')
    }),
  )
})

test('permanent deletion keeps the private ref only while nothing else has the commit', async () => {
  await run(
    Effect.gen(function* () {
      const { path, link, archive, remove, retired, catalog } = yield* branchScenario()
      const head = yield* commit(path, 'work')

      yield* link(head)

      yield* archive()

      yield* remove()

      expect(yield* catalog.archives.reclaimed(path)).toEqual(Option.none())
      expect(yield* retired).toBe(`refs/harness/retired/${branch}/${head}`)
    }),
  )

  await run(
    Effect.gen(function* () {
      const { project, path, link, archive, remove, retired, catalog } = yield* branchScenario()
      const head = yield* commit(path, 'work')

      yield* link(head)

      yield* archive()

      yield* git(project, ['tag', 'keep-work', head])

      yield* remove()

      expect(yield* catalog.archives.reclaimed(path)).toEqual(Option.none())
      expect(yield* retired).toBe('')
      expect(yield* git(project, ['rev-parse', 'refs/tags/keep-work'])).toBe(head)
    }),
  )
})

test('deleting one archive keeps the private ref that another archive shares', async () => {
  await run(
    Effect.gen(function* () {
      const { project, path, merge, place, archive, remove, retired } = yield* branchScenario()
      const head = yield* commit(path, 'work')

      yield* merge(branch)

      yield* archive()

      yield* git(project, ['branch', branch, head])

      const second = yield* place('second', branch)

      yield* archive(second)

      yield* remove()

      expect(yield* retired).toBe(`refs/harness/retired/${branch}/${head}`)

      yield* remove(second)

      expect(yield* retired).toBe('')
    }),
  )
})
