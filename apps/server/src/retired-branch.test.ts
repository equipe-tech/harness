import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, FileSystem, Layer, Option } from 'effect'

import { git, localBranches, readCheckout } from './git-checkout.ts'
import { makePullRequestStore } from './pull-request-store.ts'
import { commit, pullRequest, push, repository } from './pull-request.fixture.ts'
import { run } from './scenario.test-utils.ts'
import { allocateWorktree } from './worktree-allocation.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'
import { archivedCheckout } from './worktree-storage-inspection.ts'

const branch = 'fix/login'

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-retired-' })
  const database = join(directory, 'threads.sqlite')
  const root = join(directory, 'worktrees')
  const project = yield* repository(join(directory, 'project'))

  const services = yield* Layer.build(
    worktreeReclaimLayer(() => root).pipe(Layer.provideMerge(threadCatalogLayer(database))),
  )

  const catalog = Context.get(services, ThreadCatalog)
  const reclaim = Context.get(services, WorktreeReclaim)

  const { path, id } = yield* Effect.scoped(
    Effect.gen(function* () {
      const created = yield* allocateWorktree({
        project,
        root,
        start: git(project, ['rev-parse', 'main']),
        automaticName: branch,
        branches: ['main'],
        reserved: reclaim.reserved,
      })

      const owner = yield* catalog.create({
        cwd: created.path,
        project,
        automaticBranch: created.automaticBranch,
        systemPrompt: '',
        model: 'fixture',
        thinking: 'low',
        speed: 'standard',
      })

      return { path: created.path, id: owner }
    }),
  )

  const pullRequests = yield* makePullRequestStore(database)
  const thread = { id, project, cwd: path }

  const link = (head: string) =>
    pullRequests.observe(pullRequest(7, branch, head)).pipe(
      Effect.andThen(
        pullRequests.save({
          thread: id,
          owner: 'acme',
          name: 'widgets',
          number: 7,
          source: 'Branch',
          branch,
          dismissed: 0,
          linkedAt: 1,
        }),
      ),
    )

  const archive = archivedCheckout(fs, thread).pipe(
    Effect.flatMap((identity) => catalog.archives.archive(id, 1, identity)),
    Effect.andThen(reclaim.reclaim(thread)),
  )

  const merge = (name: string) =>
    git(project, ['merge', '--quiet', '--no-ff', '-m', `Merge ${name}`, name]).pipe(
      Effect.andThen(push(project, 'main')),
    )

  return {
    fs,
    project,
    path,
    thread,
    catalog,
    reclaim,
    link,
    merge,
    archive,
    restore: reclaim.restore(thread, catalog.archives.unarchive(id)),
    branches: localBranches(project).pipe(Effect.map((names) => names.toSorted())),
  }
})

test('archive removes the branch of a pull request and unarchive recreates it with its upstream', async () => {
  await run(
    Effect.gen(function* () {
      const { project, path, thread, link, archive, restore, branches, reclaim, catalog } =
        yield* scenario

      const head = yield* commit(path, 'work')

      yield* push(path, branch)

      yield* git(path, ['branch', '--quiet', '--set-upstream-to', `origin/${branch}`])

      yield* link(head)

      yield* git(project, ['update-ref', '-d', `refs/remotes/origin/${branch}`])

      expect((yield* archive)._tag).toBe('Removed')
      expect(yield* branches).toEqual(['main'])

      yield* restore

      expect(yield* readCheckout(path)).toEqual({ git: true, branch })
      expect(yield* git(path, ['rev-parse', 'HEAD'])).toBe(head)
      expect(yield* git(project, ['config', `branch.${branch}.remote`])).toBe('origin')
      expect(yield* git(project, ['for-each-ref', 'refs/harness/retired'])).toBe('')

      const saved = Option.getOrThrow(yield* catalog.find(thread.id))

      expect((yield* reclaim.recovery.inspect({ ...saved, id: thread.id })).failure).toBeNull()
    }),
  )
})

test('archive keeps a branch with commits that its pull request does not have', async () => {
  await run(
    Effect.gen(function* () {
      const { path, link, archive, branches } = yield* scenario

      yield* link(yield* commit(path, 'published'))

      yield* commit(path, 'only here')

      expect((yield* archive)._tag).toBe('Removed')
      expect(yield* branches).toEqual([branch, 'main'])
    }),
  )
})

test('unarchive detaches at the saved commit when another task took the branch name', async () => {
  await run(
    Effect.gen(function* () {
      const { project, path, link, archive, restore } = yield* scenario
      const head = yield* commit(path, 'work')

      yield* link(head)

      yield* archive

      yield* git(project, ['branch', branch, 'main'])

      const other = yield* git(project, ['rev-parse', branch])

      yield* restore

      expect(yield* readCheckout(path)).toEqual({ git: true, branch: null })
      expect(yield* git(path, ['rev-parse', 'HEAD'])).toBe(head)
      expect(yield* git(project, ['rev-parse', branch])).toBe(other)
    }),
  )
})

test('the sweep retires only merged branches that nothing else holds', async () => {
  await run(
    Effect.gen(function* () {
      const { project, path, merge, reclaim, branches } = yield* scenario

      const work = Effect.fnUntraced(function* (name: string) {
        yield* git(project, ['switch', '--quiet', '-c', name, 'main'])

        const head = yield* commit(project, name)

        yield* git(project, ['switch', '--quiet', 'main'])

        return head
      })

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

      expect(
        yield* git(project, ['rev-parse', `refs/harness/retired/refactor/merged/${merged}`]),
      ).toBe(merged)
    }),
  )
})

test('a merged branch stays while an archived snapshot needs it', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, path, merge, archive, restore, reclaim, branches } = yield* scenario

      yield* commit(path, 'work')

      yield* merge(branch)

      yield* fs.writeFileString(join(path, 'draft'), 'unsaved')

      yield* reclaim.configure({ hours: 0, snapshotChanges: true })

      expect((yield* archive)._tag).toBe('Removed')

      yield* reclaim.scheduled

      expect(yield* branches).toEqual([branch, 'main'])

      yield* restore

      expect(yield* readCheckout(path)).toEqual({ git: true, branch })
      expect(yield* fs.readFileString(join(path, 'draft'))).toBe('unsaved')
    }),
  )
})

test('cleanup without an archived identity takes only a checkout older than the archive', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, path, thread, catalog, reclaim } = yield* scenario
      const created = Option.getOrThrow((yield* fs.stat(path)).birthtime).getTime()

      yield* catalog.archives.archive(thread.id, created - 60_000)

      yield* reclaim.scheduled

      expect(yield* fs.exists(path)).toBe(true)

      yield* catalog.archives.unarchive(thread.id)

      yield* catalog.archives.archive(thread.id, created + 60_000)

      yield* reclaim.scheduled

      expect(yield* fs.exists(path)).toBe(false)
    }),
  )
})
