import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { InputId, ThreadId as ThreadIds } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { Checkout } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem, Layer, Option, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { branchExists, git, readCheckout } from './git-checkout.ts'
import { ThreadArchive, threadArchiveLayer } from './thread-archive.ts'
import { savedEvents } from './thread-attempt.ts'
import { ThreadCreation, threadCreationLayer } from './thread-creation.ts'
import { ThreadDeletion, threadDeletionLayer } from './thread-deletion.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'

const commit = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit']

const answered = () => Stream.make(assistantText('Done.'), responseEnded())

const archiveScenario = <A, E>(
  scripts: Parameters<typeof scriptedProvider>[0],
  use: (fixture: {
    readonly project: string
    readonly root: string
    readonly database: string
    readonly create: (text: string, checkout: Checkout) => Effect.Effect<ThreadId, unknown>
  }) => Effect.Effect<
    A,
    E,
    | ThreadArchive
    | ThreadDeletion
    | ThreadCatalog
    | ThreadExecution
    | WorkspaceReader
    | WorktreeReclaim
    | FileSystem.FileSystem
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-thread-archive-' })
    const repository = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-repo-' })
    const project = yield* fs.realPath(repository)
    const root = join(directory, 'worktrees')
    const database = join(directory, 'threads.sqlite')

    yield* git(project, ['init', '--quiet', '--initial-branch=main'])

    yield* fs.writeFileString(join(project, '.gitignore'), 'node_modules/\n')

    yield* git(project, ['add', '.gitignore'])

    yield* git(project, [...commit, '--quiet', '--message', 'Ignore dependencies'])

    const provider = scriptedProvider(scripts)
    const catalog = threadCatalogLayer(database)

    const execution = threadExecutionLayer(database, () => provider.layer).pipe(
      Layer.provide(BunServices.layer),
    )

    const reclaim = worktreeReclaimLayer(() => root).pipe(
      Layer.provide([catalog, BunServices.layer]),
    )

    const services = Layer.mergeAll(
      threadCreationLayer(
        () => provider.layer,
        () => root,
      ),
      threadArchiveLayer(database),
      threadDeletionLayer(database),
      localWorkspace(database),
    ).pipe(Layer.provideMerge(Layer.mergeAll(execution, reclaim, catalog, BunServices.layer)))

    return yield* Effect.gen(function* () {
      const creation = yield* ThreadCreation
      const threads = yield* ThreadExecution

      yield* (yield* ThreadCatalog).addProject(project)

      const create = (text: string, checkout: Checkout) =>
        Effect.gen(function* () {
          const id = yield* creation.create({
            inputId: InputId.make(`input-${text}`),
            text,
            project,
            checkout,
            model: 'stub',
            thinking: 'low',
            speed: 'standard',
          })

          yield* Stream.runDrain(threads.follow({ id, after: 0, resume: false }))

          return id
        })

      return yield* use({ project, root, database, create })
    }).pipe(Effect.provide(services))
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds'))

const cwdOf = (id: ThreadId) =>
  Effect.flatMap(ThreadCatalog, (catalog) => catalog.find(id)).pipe(
    Effect.map((thread) => Option.getOrThrow(thread).cwd),
  )

test('archiving removes a clean worktree with its ignored files and unarchiving restores it', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([answered], ({ project, create }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const archive = yield* ThreadArchive
        const execution = yield* ThreadExecution
        const reader = yield* WorkspaceReader
        const id = yield* create('Fix the login form', { _tag: 'NewWorktree', base: 'main' })
        const cwd = yield* cwdOf(id)

        yield* fs.makeDirectory(join(cwd, 'node_modules'))

        yield* fs.writeFileString(join(cwd, 'node_modules', 'cache.js'), 'cached\n')

        const outcome = yield* archive.archive(id)
        const removed = !(yield* fs.exists(cwd))
        const branchKept = yield* branchExists(project, 'harness/fix-the-login-form')
        const listed = yield* reader.readWorkspace()

        const rejected = yield* execution
          .submit({ id, inputId: InputId.make('after-archive'), text: 'Continue.' })
          .pipe(Effect.flip)

        yield* archive.unarchive(id)

        const restored = yield* readCheckout(cwd)
        const reopened = yield* reader.readWorkspace()

        return { cwd, outcome, removed, branchKept, listed, rejected, restored, reopened }
      }),
    ),
  )

  expect(observed.outcome).toEqual({ _tag: 'Removed', path: observed.cwd })
  expect(observed.removed).toBe(true)
  expect(observed.branchKept).toBe(true)
  expect(observed.listed.threads[0]?.archivedAt).toBeNumber()
  expect(observed.rejected).toMatchObject({ _tag: 'WorkspaceError', reason: 'Archived' })
  expect(observed.restored).toEqual({ git: true, branch: 'harness/fix-the-login-form' })
  expect(observed.reopened.threads[0]?.archivedAt).toBeUndefined()
})

test('archiving keeps a worktree that another thread uses or that holds unsaved work', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([answered, answered], ({ project, create }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const archive = yield* ThreadArchive
        const reclaim = yield* WorktreeReclaim
        const first = yield* create('Shared work', { _tag: 'NewWorktree', base: 'main' })
        const cwd = yield* cwdOf(first)
        const second = yield* create('Second pass', { _tag: 'Worktree', path: cwd })
        const shared = yield* archive.archive(first)

        yield* fs.writeFileString(join(cwd, 'draft.txt'), 'Unsaved.\n')

        const uncommitted = yield* archive.archive(second)

        yield* fs.remove(join(cwd, 'draft.txt'))

        yield* git(cwd, ['switch', '--quiet', '--detach'])

        yield* git(cwd, [...commit, '--quiet', '--allow-empty', '--message', 'Detached work'])

        yield* reclaim.reclaimIdle

        const unreachableKept = yield* fs.exists(cwd)

        yield* git(project, ['branch', 'saved', yield* git(cwd, ['rev-parse', 'HEAD'])])

        yield* reclaim.reclaimIdle

        return { cwd, shared, uncommitted, unreachableKept, removed: !(yield* fs.exists(cwd)) }
      }),
    ),
  )

  expect(observed.shared).toEqual({ _tag: 'Kept', path: observed.cwd, reason: 'Shared' })

  expect(observed.uncommitted).toEqual({
    _tag: 'Kept',
    path: observed.cwd,
    reason: 'UncommittedChanges',
  })

  expect(observed.unreachableKept).toBe(true)
  expect(observed.removed).toBe(true)
})

test('archiving refuses a thread whose failed run stays open', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([], ({ create }) =>
      Effect.gen(function* () {
        const archive = yield* ThreadArchive
        const reader = yield* WorkspaceReader
        const id = yield* create('Failing work', { _tag: 'Current' })
        const refused = yield* archive.archive(id).pipe(Effect.flip)
        const listed = yield* reader.readWorkspace()

        return { refused, archivedAt: listed.threads[0]?.archivedAt }
      }),
    ),
  )

  expect(observed.refused).toMatchObject({ _tag: 'WorkspaceError', reason: 'OpenRun' })
  expect(observed.archivedAt).toBeUndefined()
})

test('sending input to an archived thread unarchives it and restores its worktree', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([answered, answered], ({ create }) =>
      Effect.gen(function* () {
        const archive = yield* ThreadArchive
        const execution = yield* ThreadExecution
        const reader = yield* WorkspaceReader
        const id = yield* create('Resume later', { _tag: 'NewWorktree', base: 'main' })
        const cwd = yield* cwdOf(id)

        yield* archive.archive(id)

        yield* archive.reopen(id)

        yield* execution.submit({ id, inputId: InputId.make('resume'), text: 'Continue.' })

        const restored = yield* readCheckout(cwd)
        const listed = yield* reader.readWorkspace()

        return { restored, archivedAt: listed.threads[0]?.archivedAt }
      }),
    ),
  )

  expect(observed.restored).toEqual({ git: true, branch: 'harness/resume-later' })
  expect(observed.archivedAt).toBeUndefined()
})

test('deleting a coordinator erases its workers and history and forces out its last worktree user', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([answered, answered], ({ project, database, create }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const catalog = yield* ThreadCatalog
        const deletion = yield* ThreadDeletion
        const reader = yield* WorkspaceReader
        const first = yield* create('Shared work', { _tag: 'NewWorktree', base: 'main' })
        const cwd = yield* cwdOf(first)
        const second = yield* create('Second pass', { _tag: 'Worktree', path: cwd })
        const worker = ThreadIds.make('worker-of-second')

        yield* catalog.prepareWorker(worker, second)

        const sharedImpact = yield* deletion.impact(first)
        const shared = yield* deletion.remove(first)

        yield* fs.writeFileString(join(cwd, 'draft.txt'), 'Unsaved.\n')

        const dirtyImpact = yield* deletion.impact(second)
        const removed = yield* deletion.remove(second)
        const listed = yield* reader.readWorkspace()
        const history = yield* reader.GetThread({ id: second }).pipe(Effect.flip)
        const events = yield* savedEvents(database, second)

        return {
          cwd,
          sharedImpact,
          shared,
          dirtyImpact,
          removed,
          gone: !(yield* fs.exists(cwd)),
          branchKept: yield* branchExists(project, 'harness/shared-work'),
          workerKept: Option.isSome(yield* catalog.find(worker)),
          listed: listed.threads.length,
          history,
          events: events.length,
        }
      }),
    ),
  )

  expect(observed.sharedImpact).toEqual({
    workers: 0,
    worktree: { path: observed.cwd, state: 'Shared' },
  })

  expect(observed.shared).toEqual({ _tag: 'Kept', path: observed.cwd, reason: 'Shared' })

  expect(observed.dirtyImpact).toEqual({
    workers: 1,
    worktree: { path: observed.cwd, state: 'UncommittedChanges' },
  })

  expect(observed.removed).toEqual({ _tag: 'Removed', path: observed.cwd })
  expect(observed.gone).toBe(true)
  expect(observed.branchKept).toBe(true)
  expect(observed.workerKept).toBe(false)
  expect(observed.listed).toBe(0)
  expect(observed.history).toMatchObject({ _tag: 'WorkspaceError', reason: 'NotFound' })
  expect(observed.events).toBe(0)
})

test('deleting refuses a thread whose run stays open and keeps its history', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([], ({ create }) =>
      Effect.gen(function* () {
        const deletion = yield* ThreadDeletion
        const reader = yield* WorkspaceReader
        const id = yield* create('Failing work', { _tag: 'Current' })
        const refused = yield* deletion.remove(id).pipe(Effect.flip)
        const listed = yield* reader.readWorkspace()

        return { refused, listed: listed.threads.length }
      }),
    ),
  )

  expect(observed.refused).toMatchObject({ _tag: 'WorkspaceError', reason: 'OpenRun' })
  expect(observed.listed).toBe(1)
})
