import { join } from 'node:path'

import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, FileSystem, Layer } from 'effect'

import { directoryIdentity } from './checkout-repair-path.ts'
import { git, localBranches } from './git-checkout.ts'
import { makePullRequestStore } from './pull-request-store.ts'
import { commit, pullRequest, push, repository } from './pull-request.fixture.ts'
import { allocateWorktree } from './worktree-allocation.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'
import { archivedCheckout } from './worktree-storage-inspection.ts'

export const branch = 'fix/login'

const settings = {
  systemPrompt: '',
  model: 'fixture',
  thinking: 'low',
  speed: 'standard',
} as const

export const branchScenario = Effect.fnUntraced(function* (
  override: (fs: FileSystem.FileSystem) => Partial<FileSystem.FileSystem> = () => ({}),
) {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-retired-' })
  const database = join(directory, 'threads.sqlite')
  const root = join(directory, 'worktrees')
  const project = yield* repository(join(directory, 'project'))
  const files = Layer.succeed(FileSystem.FileSystem, { ...fs, ...override(fs) })

  const services = yield* Layer.build(
    worktreeReclaimLayer(() => root).pipe(
      Layer.provideMerge(threadCatalogLayer(database)),
      Layer.provide(files),
    ),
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
        ...settings,
        cwd: created.path,
        project,
        automaticBranch: created.automaticBranch,
      })

      return { path: created.path, id: owner }
    }),
  )

  yield* catalog.storage.bindDirectory(project, yield* directoryIdentity(fs, project))

  const pullRequests = yield* makePullRequestStore(database)
  const thread = { id, project, cwd: path }

  const link = (head: string, name = branch, dismissed: 0 | 1 = 0) =>
    pullRequests.observe(pullRequest(7, name, head)).pipe(
      Effect.andThen(
        pullRequests.save({
          thread: id,
          owner: 'acme',
          name: 'widgets',
          number: 7,
          source: 'Branch',
          branch: name,
          dismissed,
          linkedAt: 1,
        }),
      ),
    )

  const archive = (target = thread) =>
    archivedCheckout(fs, target).pipe(
      Effect.flatMap((identity) => catalog.archives.archive(target.id, 1, identity)),
      Effect.andThen(reclaim.reclaim(target)),
    )

  const restore = (target = thread) =>
    reclaim.restore(target, catalog.archives.unarchive(target.id))

  const remove = Effect.fnUntraced(function* (target: typeof thread = thread) {
    const { pending } = yield* reclaim.planDiscard(target, [target.id])

    yield* catalog.deletions.remove(
      target.id,
      yield* catalog.deletions.snapshot(target.id),
      pending,
    )

    yield* reclaim.reclaimIdle
  })

  const place = Effect.fnUntraced(function* (name: string, target: string) {
    const cwd = join(root, name)

    yield* git(project, ['worktree', 'add', '--quiet', cwd, target])

    return { id: yield* catalog.create({ ...settings, cwd, project }), project, cwd }
  })

  const merge = (name: string) =>
    git(project, ['merge', '--quiet', '--no-ff', '-m', `Merge ${name}`, name]).pipe(
      Effect.andThen(push(project, 'main')),
    )

  const work = Effect.fnUntraced(function* (name: string) {
    yield* git(project, ['switch', '--quiet', '-c', name, 'main'])

    const head = yield* commit(project, name)

    yield* git(project, ['switch', '--quiet', 'main'])

    return head
  })

  return {
    fs,
    project,
    path,
    thread,
    catalog,
    reclaim,
    link,
    merge,
    work,
    place,
    archive,
    restore,
    remove,
    branches: localBranches(project).pipe(Effect.map((names) => names.toSorted())),
    retired: git(project, ['for-each-ref', '--format=%(refname)', 'refs/harness/retired']),
  }
})
