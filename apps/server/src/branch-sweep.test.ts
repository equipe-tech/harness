import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { Effect } from 'effect'

import { git, readCheckout } from './git-checkout.ts'
import { commit, push, repository } from './pull-request.fixture.ts'
import { branch, branchScenario } from './retired-branch.fixture.ts'
import { mergedBranches, retireMergedBranches } from './retired-branch.ts'
import { run } from './scenario.test-utils.ts'

test('the sweep retires only merged branches that nothing else holds, without running hooks', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, path, merge, work, reclaim, catalog, branches, retired } =
        yield* branchScenario()

      const merged = yield* work('refactor/merged')

      yield* work('refactor/unmerged')

      yield* work('develop')

      yield* commit(path, 'active work')

      yield* merge('refactor/merged')

      yield* merge('develop')

      yield* merge(branch)

      yield* git(project, ['update-ref', 'refs/remotes/origin/develop', 'develop'])

      yield* git(project, ['branch', 'chore/untouched'])

      yield* git(project, ['switch', '--quiet', '--detach'])

      yield* git(path, ['switch', '--quiet', '--detach'])

      const hook = join(project, '.git', 'hooks', 'reference-transaction')
      const marker = join(project, '..', 'hook-ran')

      yield* fs.makeDirectory(join(hook, '..'), { recursive: true })

      yield* fs.writeFileString(hook, `#!/bin/sh\ntouch '${marker}'\n`)

      yield* fs.chmod(hook, 0o755)

      const nested = join(path, 'nested')

      yield* fs.makeDirectory(nested)

      yield* catalog.create({
        cwd: nested,
        project,
        systemPrompt: '',
        model: 'fixture',
        thinking: 'low',
        speed: 'standard',
      })

      yield* reclaim.configure({ hours: 'Keep', snapshotChanges: false })

      yield* reclaim.scheduled

      expect(yield* branches).toContain('refactor/merged')

      yield* reclaim.configure({ hours: 0, snapshotChanges: false })

      yield* reclaim.scheduled

      expect(yield* branches).toEqual([
        'chore/untouched',
        'develop',
        branch,
        'main',
        'refactor/unmerged',
      ])

      expect(yield* retired).toBe(`refs/harness/retired/refactor/merged/${merged}`)
      expect(yield* fs.exists(marker)).toBe(false)
    }),
  )
})

test('a merged branch stays while an archived snapshot needs it', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, path, merge, archive, restore, reclaim, branches } = yield* branchScenario()

      yield* commit(path, 'work')

      yield* merge(branch)

      yield* fs.writeFileString(join(path, 'draft'), 'unsaved')

      yield* reclaim.configure({ hours: 0, snapshotChanges: true })

      expect((yield* archive())._tag).toBe('Removed')

      yield* reclaim.scheduled

      expect(yield* branches).toEqual([branch, 'main'])

      yield* restore()

      expect(yield* readCheckout(path)).toEqual({ git: true, branch })
      expect(yield* fs.readFileString(join(path, 'draft'))).toBe('unsaved')
    }),
  )
})

test('a branch that moves after the scan stays, and the others still go', async () => {
  await run(
    Effect.gen(function* () {
      const { project, merge, work, branches } = yield* branchScenario()

      yield* work('refactor/moved')

      yield* work('refactor/settled')

      yield* merge('refactor/moved')

      yield* merge('refactor/settled')

      const merged = yield* mergedBranches(project, 'refs/heads')

      yield* git(project, ['switch', '--quiet', 'refactor/moved'])

      const late = yield* commit(project, 'late')

      yield* git(project, ['switch', '--quiet', 'main'])

      yield* retireMergedBranches(project, merged)

      expect(yield* branches).toEqual([branch, 'main', 'refactor/moved'])
      expect(yield* git(project, ['rev-parse', 'refactor/moved'])).toBe(late)
    }),
  )
})

test('the sweep skips another repository at the project path', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, merge, work, reclaim, branches } = yield* branchScenario()

      yield* work('refactor/merged')

      yield* merge('refactor/merged')

      yield* fs.rename(project, `${project}-moved`)

      yield* fs.copy(`${project}-moved`, project)

      yield* reclaim.scheduled

      expect(yield* branches).toContain('refactor/merged')
    }),
  )
})

test('the sweep skips a project whose Git directory lost a live worktree', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, merge, work, reclaim, branches } = yield* branchScenario()

      yield* work('refactor/merged')

      yield* merge('refactor/merged')

      yield* fs.remove(join(project, '.git', 'worktrees'), { recursive: true })

      yield* reclaim.scheduled

      expect(yield* branches).toContain('refactor/merged')
    }),
  )
})

test('the sweep skips a Git directory without any commit that the catalog saved', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, archive, merge, work, reclaim, branches } = yield* branchScenario()

      yield* archive()

      const other = yield* repository(join(project, '..', 'other'))

      yield* git(other, ['commit', '--quiet', '--amend', '--allow-empty', '-m', 'unrelated'])

      yield* push(other, 'main')

      yield* git(other, ['reflog', 'expire', '--expire=now', '--all'])

      yield* git(other, ['prune', '--expire=now'])

      yield* fs.remove(join(project, '.git'), { recursive: true })

      yield* fs.rename(join(other, '.git'), join(project, '.git'))

      yield* work('refactor/merged')

      yield* merge('refactor/merged')

      yield* reclaim.scheduled

      expect(yield* branches).toContain('refactor/merged')
    }),
  )
})

test('a single branch counts as merged only with commits of its own', async () => {
  await run(
    Effect.gen(function* () {
      const { project, merge, work } = yield* branchScenario()

      yield* git(project, ['branch', 'chore/first', 'main'])

      yield* commit(project, 'on main')

      yield* git(project, ['branch', 'chore/later', 'main'])

      const head = yield* work('refactor/merged')

      yield* merge('refactor/merged')

      expect(yield* mergedBranches(project, 'refs/heads/chore/first')).toEqual([])
      expect(yield* mergedBranches(project, 'refs/heads/chore/later')).toEqual([])

      expect(yield* mergedBranches(project, 'refs/heads/refactor/merged')).toEqual([
        { branch: 'refactor/merged', head },
      ])
    }),
  )
})

test('choosing Keep during the scan stops the sweep', async () => {
  await run(
    Effect.gen(function* () {
      let project = ''
      let keep: Effect.Effect<void> = Effect.void

      const scenario = yield* branchScenario((fs) => ({
        stat: (path) =>
          path === project
            ? Effect.suspend(() => {
                const choose = keep

                keep = Effect.void

                return Effect.andThen(choose, fs.stat(path))
              })
            : fs.stat(path),
      }))

      const { merge, work, reclaim, branches } = scenario

      yield* work('refactor/merged')

      yield* merge('refactor/merged')

      project = scenario.project

      keep = reclaim.configure({ hours: 'Keep', snapshotChanges: false }).pipe(Effect.orDie)

      yield* reclaim.scheduled

      expect(yield* branches).toContain('refactor/merged')
    }),
  )
})
