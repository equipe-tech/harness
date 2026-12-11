import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Option } from 'effect'

import { git, localBranches, readCheckout } from './git-checkout.ts'
import { makeRenameBranch } from './rename-branch.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { allocateWorktree } from './worktree-allocation.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'

const commit = [
  '-c',
  'user.name=Fixture',
  '-c',
  'user.email=test@example.com',
  'commit',
  '--allow-empty',
]

const scenario = Effect.gen(function* () {
  const { fs, directory, database, cwd: project } = yield* threadProject
  const root = join(directory, 'worktrees')

  yield* git(project, ['init', '--quiet', '--initial-branch=main'])

  yield* git(project, [...commit, '-m', 'Base'])

  const services = yield* Layer.build(
    worktreeReclaimLayer(() => root).pipe(
      Layer.provideMerge(threadCatalogLayer(database)),
      Layer.provide(BunServices.layer),
    ),
  )

  const catalog = Context.get(services, ThreadCatalog)
  const reclaim = Context.get(services, WorktreeReclaim)
  const tool = makeRenameBranch(catalog, reclaim)

  const { path, owner } = yield* Effect.scoped(
    Effect.gen(function* () {
      const created = yield* allocateWorktree({
        project,
        root,
        base: 'main',
        semanticName: 'chore/investigate',
        fallback: 'harness/1234',
        messageSlug: 'investigate',
        branches: ['main'],
        reserved: reclaim.reserved,
      })

      const id = yield* catalog.create({
        cwd: created.path,
        project,
        automaticBranch: created.automaticBranch,
        systemPrompt: '',
        model: 'fixture',
        thinking: 'low',
        speed: 'standard',
      })

      return { path: created.path, owner: id }
    }),
  )

  const rename = (name: string, threadId = owner) =>
    tool.prepare({ name }).pipe(
      Effect.flatMap((call) =>
        call.run({
          threadId,
          workingDirectory: path,
          runId: RunId.make('run'),
          toolCallId: ToolCallId.make('rename'),
        }),
      ),
    )

  const thread = { project, cwd: path }

  const archive = catalog.archives.archive(owner, 1).pipe(Effect.andThen(reclaim.reclaim(thread)))

  const restore = reclaim.restore(thread, catalog.archives.unarchive(owner))

  return { project, path, fs, rename, archive, restore, catalog }
})

test('renames one automatic branch in place and restores its commit without taking a reused name', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { project, path, fs, rename, archive, restore, catalog } = yield* scenario
      const original = yield* git(path, ['rev-parse', 'HEAD'])

      yield* fs.writeFileString(join(path, 'draft'), 'unfinished')

      yield* git(path, ['add', 'draft'])

      yield* rename('fix/login')

      const staged = yield* git(path, ['show', ':draft'])
      const active = yield* localBranches(project)

      yield* git(path, ['reset', '--hard'])

      yield* archive

      const archived = yield* localBranches(project)

      yield* git(project, [...commit, '-m', 'New base'])

      yield* git(project, ['branch', 'fix/login'])

      yield* restore

      return {
        staged,
        active,
        archived,
        original,
        head: yield* git(path, ['rev-parse', 'HEAD']),
        checkout: yield* readCheckout(path),
        recorded: Option.getOrThrow(yield* catalog.branches.find(path)).branch,
        anchors: yield* git(project, ['for-each-ref', 'refs/harness']),
      }
    }),
  )

  expect(result.staged).toBe('unfinished')
  expect(result.active.toSorted()).toEqual(['fix/login', 'main'])
  expect(result.archived).toEqual(['main'])
  expect(result.head).toBe(result.original)
  expect(result.checkout.branch).toBe('fix/login-2')
  expect(result.recorded).toBe('fix/login-2')
  expect(result.anchors).toBe('')
})

test('rejects other threads, invalid names, local collisions and a switched checkout', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { project, path, rename } = yield* scenario

      yield* git(project, ['branch', 'fix/taken'])

      const foreign = yield* rename('fix/other', ThreadId.make('worker')).pipe(Effect.flip)
      const invalid = yield* rename('-M').pipe(Effect.flip)
      const conflict = yield* rename('fix/taken').pipe(Effect.flip)

      yield* git(path, ['switch', 'fix/taken'])

      const switched = yield* rename('fix/wrong').pipe(Effect.flip)

      return {
        failures: [foreign, invalid, conflict, switched].map((error) => error._tag),
        branches: yield* localBranches(project),
      }
    }),
  )

  expect(result.failures).toEqual(['ToolFailure', 'ToolFailure', 'ToolFailure', 'ToolFailure'])
  expect(result.branches.toSorted()).toEqual(['chore/investigate', 'fix/taken', 'main'])
})

test.each([
  ['published', ['update-ref', 'refs/remotes/origin/chore/investigate', 'HEAD']],
  ['configured', ['config', 'branch.chore/investigate.remote', 'origin']],
  ['committed', [...commit, '-m', 'Keep this commit']],
  ['unverifiable', ['reflog', 'expire', '--expire=all', 'refs/heads/chore/investigate']],
] as const)('preserves the branch on rename and reclaim when it is %s', async (_, change) => {
  const result = await run(
    Effect.gen(function* () {
      const { project, path, rename, archive } = yield* scenario

      yield* git(path, change)

      const failure = yield* rename('fix/login').pipe(Effect.flip)
      const outcome = yield* archive

      return { failure, outcome, branches: yield* localBranches(project) }
    }),
  )

  expect(result.failure._tag).toBe('ToolFailure')
  expect(result.outcome._tag).toBe('Removed')
  expect(result.branches.toSorted()).toEqual(['chore/investigate', 'main'])
})
