import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Exit, Fiber, Layer, Option } from 'effect'

import { git, localBranches, readCheckout } from './git-checkout.ts'
import { makeRenameBranch, renameAutomaticBranch } from './rename-branch.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { allocateWorktree } from './worktree-allocation.ts'
import { commit, waitingForName } from './worktree-placement.fixture.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'
import { archivedCheckout } from './worktree-storage-inspection.ts'

const openBranchCatalog = Effect.fnUntraced(function* (database: string, root: string) {
  const services = yield* Layer.build(
    worktreeReclaimLayer(() => root).pipe(
      Layer.provideMerge(threadCatalogLayer(database)),
      Layer.provide(BunServices.layer),
    ),
  )

  const catalog = Context.get(services, ThreadCatalog)
  const reclaim = Context.get(services, WorktreeReclaim)

  return { catalog, reclaim }
})

const scenario = Effect.gen(function* () {
  const { fs, directory, database, cwd: project } = yield* threadProject
  const root = join(directory, 'worktrees')

  yield* git(project, ['init', '--quiet', '--initial-branch=main'])

  yield* git(project, [...commit, '--allow-empty', '-m', 'Base'])

  const { catalog, reclaim } = yield* openBranchCatalog(database, root)
  const tool = makeRenameBranch(catalog, reclaim)

  const { path, owner } = yield* Effect.scoped(
    Effect.gen(function* () {
      const created = yield* allocateWorktree({
        project,
        root,
        start: git(project, ['rev-parse', 'main']),
        automaticName: 'chore/investigate',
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

  const thread = { id: owner, project, cwd: path }

  const archive = archivedCheckout(fs, thread).pipe(
    Effect.flatMap((identity) => catalog.archives.archive(owner, 1, identity)),
    Effect.andThen(reclaim.reclaim(thread)),
  )

  const restore = reclaim.restore(thread, catalog.archives.unarchive(owner))

  return {
    project,
    path,
    fs,
    rename,
    archive,
    restore,
    catalog,
    reclaim,
    owner,
    database,
    root,
    thread,
  }
})

const originalName = 'chore/investigate'
const destination = 'chore/investigate-2'

const cancelledRestore = Effect.fnUntraced(function* (advance: boolean) {
  const { archive, database, fs, path, project, root, thread, reclaim } = yield* scenario
  const original = yield* git(path, ['rev-parse', 'HEAD'])

  expect((yield* archive)._tag).toBe('Removed')

  if (advance) {
    yield* git(project, [...commit, '--allow-empty', '-m', 'New base'])
  }

  yield* git(project, ['branch', originalName])

  const other = yield* git(project, ['rev-parse', originalName])

  const fiber = yield* Effect.forkChild(reclaim.restore(thread, Effect.interrupt))

  expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true)

  expect(yield* fs.exists(path)).toBe(false)

  const { catalog, reclaim: reopened } = yield* openBranchCatalog(database, root)
  const retry = reopened.restore(thread, catalog.archives.unarchive(thread.id))

  return { retry, catalog, thread, project, path, original, other, fs }
})

test.each([
  { reuse: 'same commit', advance: false },
  { reuse: 'later commit', advance: true },
])(
  'retries a cancelled automatic restore after restart with a reused name: $reuse',
  ({ advance }) =>
    run(
      Effect.gen(function* () {
        const { retry, catalog, thread, project, path, original, other } =
          yield* cancelledRestore(advance)

        yield* retry

        expect((yield* readCheckout(path)).branch).toBe(destination)
        expect(yield* git(path, ['rev-parse', 'HEAD'])).toBe(original)
        expect(yield* git(project, ['rev-parse', originalName])).toBe(other)
        expect(Option.getOrThrow(yield* catalog.find(thread.id)).archivedAt).toBeNull()
        expect(yield* catalog.archives.reclaimed(path)).toEqual(Option.none())
      }),
    ),
)

test.each(['replaced', 'advanced', 'foreign checkout', 'held elsewhere'])(
  'rejects a changed retry destination: %s',
  (mode) =>
    run(
      Effect.gen(function* () {
        const { retry, catalog, thread, project, path, other, fs } = yield* cancelledRestore(false)

        if (mode === 'foreign checkout') {
          yield* git(project, ['worktree', 'add', '-q', path, originalName])
        } else if (mode === 'held elsewhere') {
          yield* git(project, ['switch', destination])
        } else {
          yield* git(project, ['branch', '-D', destination])

          if (mode === 'advanced') {
            yield* git(project, [...commit, '--allow-empty', '-m', 'Another owner'])
          }

          yield* git(project, ['branch', destination])
        }

        const branches = yield* git(project, ['show-ref', '--heads'])
        const present = yield* fs.exists(path)

        expect(yield* Effect.flip(retry)).toMatchObject({ cause: { reason: 'WorktreeConflict' } })
        expect(yield* fs.exists(path)).toBe(present)
        expect(yield* git(project, ['show-ref', '--heads'])).toBe(branches)
        expect(yield* git(project, ['rev-parse', originalName])).toBe(other)
        expect(Option.getOrThrow(yield* catalog.find(thread.id)).archivedAt).toBe(1)
      }),
    ),
)

test('restores a manual branch switch at the allocation commit without claiming it', () =>
  run(
    Effect.gen(function* () {
      const { database, root, path, archive, thread } = yield* scenario

      yield* git(path, ['switch', '-c', 'manual'])

      expect((yield* archive)._tag).toBe('Removed')

      using db = new Database(database)

      db.run('ALTER TABLE reclaimed_worktrees DROP COLUMN restore_token')

      const { catalog, reclaim } = yield* openBranchCatalog(database, root)

      expect(Option.getOrThrow(yield* catalog.archives.reclaimed(path))).toMatchObject({
        branch: 'manual',
        restoreToken: null,
      })

      yield* reclaim.restore(thread, catalog.archives.unarchive(thread.id))

      expect((yield* readCheckout(path)).branch).toBe('manual')
      expect(Option.getOrThrow(yield* catalog.branches.find(path)).branch).toBe(originalName)
    }),
  ))

test('restores the owned branch when SQLite rejects a suggested rename', async () => {
  await run(
    Effect.gen(function* () {
      const { database, path, project, threads, finish } = yield* waitingForName()
      using db = new Database(database)

      db.run(`CREATE TRIGGER reject_rename BEFORE UPDATE OF branch ON automatic_branches
        BEGIN SELECT RAISE(ABORT, 'rejected'); END`)

      yield* finish('fix/unsaved')

      expect((yield* readCheckout(path)).branch).toBe('harness/f7a313785dd5')

      expect(Option.getOrThrow(yield* threads.branches.find(path)).branch).toBe(
        'harness/f7a313785dd5',
      )

      expect((yield* localBranches(project)).toSorted()).toEqual(['harness/f7a313785dd5', 'main'])
    }),
  )
})

test('leaves a replaced ownership record alone and wakes watchers after a failed write', async () => {
  await run(
    Effect.gen(function* () {
      const { database, path, id, threads, execution, finish } = yield* waitingForName()
      const inbox = yield* execution.changes.subscribe(id)
      using db = new Database(database)

      db.run(`CREATE TRIGGER replace_owner BEFORE UPDATE OF branch ON automatic_branches
        BEGIN
          UPDATE automatic_branches SET token = 'replacement' WHERE path = OLD.path;
          SELECT RAISE(IGNORE);
        END`)

      yield* finish('fix/renamed')

      inbox.wake('Text')

      expect(yield* inbox.take).toContain('Branch')
      expect((yield* readCheckout(path)).branch).toBe('fix/renamed')

      expect(Option.getOrThrow(yield* threads.branches.find(path))).toMatchObject({
        branch: 'harness/f7a313785dd5',
        token: 'replacement',
      })
    }),
  )
})

test('does not roll back a renamed ref that gained a commit during the catalog write', async () => {
  await run(
    Effect.gen(function* () {
      const { catalog, path, owner, reclaim } = yield* scenario

      const failure = yield* renameAutomaticBranch(
        {
          ...catalog,
          branches: {
            ...catalog.branches,
            rename: (cwd, _token, name) =>
              git(cwd, [...commit, '--allow-empty', '-m', 'Intervening commit']).pipe(
                Effect.orDie,
                Effect.andThen(catalog.branches.rename(cwd, 'wrong-token', name)),
              ),
          },
        },
        reclaim,
        { _tag: 'Coordinator', owner, path },
        'fix/changed',
      ).pipe(Effect.flip)

      expect(failure._tag).toBe('ToolFailure')
      expect((yield* readCheckout(path)).branch).toBe('fix/changed')
      expect(yield* git(path, ['log', '-1', '--format=%s'])).toBe('Intervening commit')
      expect(Option.getOrThrow(yield* catalog.branches.find(path)).branch).toBe('chore/investigate')
    }),
  )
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

      yield* git(project, [...commit, '--allow-empty', '-m', 'New base'])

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
  ['committed', [...commit, '--allow-empty', '-m', 'Keep this commit']],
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
