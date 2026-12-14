import { expect, test } from 'bun:test'
import { basename, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId as ThreadIds } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { Checkout } from '@harness/contracts/workspace-rpc'
import {
  ThreadCatalog,
  threadCatalogLayer,
  withThreadLock,
} from '@harness/thread-runtime/thread-runtime'
import {
  Context,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Stream,
} from 'effect'
import type { Scope } from 'effect'

import {
  assistantText,
  hold,
  responseEnded,
  scriptedProvider,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { access, watch, workspaceClient } from './attachments.fixture.ts'
import { branchExists, git, localBranches, readCheckout } from './git-checkout.ts'
import { localProjectFolders } from './project-folders.ts'
import { TraceRetention } from './server-trace.ts'
import { serveWorkspace } from './server.ts'
import { ThreadArchive, threadArchiveLayer } from './thread-archive.ts'
import { savedEvents } from './thread-attempt.ts'
import { ThreadCreation, threadCreationLayer } from './thread-creation.ts'
import { ThreadDeletion, threadDeletionLayer } from './thread-deletion.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { workspaceStream } from './workspace-rpc.fixture.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'

const commit = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit']

const answered = () => Stream.make(assistantText('Done.'), responseEnded())

const gitProject = (fs: FileSystem.FileSystem, prefix: string) =>
  Effect.gen(function* () {
    const project = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }))

    yield* git(project, ['init', '--quiet', '--initial-branch=main'])

    yield* fs.writeFileString(join(project, '.gitignore'), 'node_modules/\n')

    yield* git(project, ['add', '.gitignore'])

    yield* git(project, [...commit, '--quiet', '--message', 'Ignore dependencies'])

    return project
  })

const archiveScenario = <A, E>(
  scripts: Parameters<typeof scriptedProvider>[0],
  use: (fixture: {
    readonly project: string
    readonly other: string
    readonly root: string
    readonly database: string
    readonly forgotten: ReadonlyArray<ReadonlyArray<string>>
    readonly create: (
      text: string,
      checkout: Checkout,
      project?: string,
    ) => Effect.Effect<ThreadId, unknown>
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
    | Scope.Scope
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-thread-archive-' })
    const project = yield* gitProject(fs, 'harness-repo-')
    const other = yield* gitProject(fs, 'harness-other-repo-')
    const root = join(directory, 'worktrees')
    const database = join(directory, 'threads.sqlite')
    const provider = scriptedProvider(scripts)
    const catalog = Layer.succeedContext(yield* Layer.build(threadCatalogLayer(database)))

    const execution = threadExecutionLayer(database, () => provider.layer, catalog).pipe(
      Layer.provide(BunServices.layer),
    )

    const reclaim = worktreeReclaimLayer(() => root).pipe(
      Layer.provide([catalog, BunServices.layer]),
    )

    const forgotten: Array<ReadonlyArray<string>> = []

    const retention = Layer.succeed(TraceRetention, {
      forgetThreads: (threads) => Effect.sync(() => forgotten.push(threads)),
    })

    const services = Layer.mergeAll(
      threadCreationLayer(
        () => provider.layer,
        () => root,
        directory,
      ),
      threadArchiveLayer(database),
      threadDeletionLayer(database),
      localWorkspace(database),
    ).pipe(
      Layer.provideMerge(Layer.mergeAll(execution, reclaim, catalog, retention, BunServices.layer)),
    )

    return yield* Effect.gen(function* () {
      const creation = yield* ThreadCreation
      const threads = yield* ThreadExecution
      const catalogService = yield* ThreadCatalog

      yield* catalogService.addProject(project)

      yield* catalogService.addProject(other)

      const create = (text: string, checkout: Checkout, target = project) =>
        Effect.gen(function* () {
          const id = yield* creation.create({
            inputId: InputId.make(`input-${text}`),
            text,
            project: target,
            checkout,
            model: 'stub',
            thinking: 'low',
            speed: 'standard',
          })

          yield* Stream.runDrain(threads.follow({ id, after: 0, resume: false }))

          return id
        })

      return yield* use({ project, other, root, database, forgotten, create })
    }).pipe(Effect.provide(services))
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds'))

const cwdOf = (id: ThreadId) =>
  Effect.flatMap(ThreadCatalog, (catalog) => catalog.find(id)).pipe(
    Effect.map((thread) => Option.getOrThrow(thread).cwd),
  )

test('a new chat cannot switch a checkout while another thread runs in a subdirectory', async () => {
  const ready = Deferred.makeUnsafe<void>()

  const observed = await Effect.runPromise(
    archiveScenario([answered, () => hold(ready), answered], ({ project, create }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const catalog = yield* ThreadCatalog
        const execution = yield* ThreadExecution
        const nested = join(project, 'client')

        yield* git(project, ['branch', 'other'])

        yield* fs.makeDirectory(nested)

        yield* catalog.addProject(nested)

        const id = yield* create('Work in client', { _tag: 'Current' }, nested)
        const inputId = InputId.make('active-edit')

        yield* execution.submit({ id, inputId, text: 'Keep working' })

        yield* Deferred.await(ready)

        const switchCheckout = create('Other branch', { _tag: 'Branch', branch: 'other' })
        const refused = yield* switchCheckout.pipe(Effect.flip)
        const during = yield* readCheckout(project)

        yield* execution.cancelInput(id, inputId)

        yield* Stream.runDrain(execution.follow({ id, after: 0, resume: false }))

        yield* switchCheckout

        return { refused, during, after: yield* readCheckout(project) }
      }),
    ),
  )

  expect(observed.refused).toMatchObject({ _tag: 'WorkspaceError', reason: 'OpenRun' })
  expect(observed.during).toEqual({ git: true, branch: 'main' })
  expect(observed.after).toEqual({ git: true, branch: 'other' })
})

const waitingCommand = (workdir?: string) => () =>
  Stream.make(
    toolCall('exec', 'await-input', {
      code: `await tools.exec_command(${JSON.stringify({
        cmd: 'read reply',
        shell: '/bin/sh',
        workdir,
        login: false,
        tty: true,
        yield_time_ms: 250,
      })})`,
    }),
    responseEnded('ToolUse'),
  )

test.each([
  {
    title: 'a command that outlives its run prevents switching its checkout until it closes',
    workdir: undefined,
  },
  {
    title: 'a command in another project reserves its physical checkout until the process exits',
    workdir: 'target',
  },
])('$title', async ({ workdir }) => {
  const observed = await Effect.runPromise(
    archiveScenario([waitingCommand(workdir), answered, answered], ({ project, other, create }) =>
      Effect.gen(function* () {
        const execution = yield* ThreadExecution

        yield* git(project, ['branch', 'feature'])

        if (workdir) {
          const fs = yield* FileSystem.FileSystem
          const nested = join(project, 'client')

          yield* fs.makeDirectory(nested)

          yield* fs.symlink(nested, join(other, workdir))
        }

        const id = yield* create('Open command', { _tag: 'Current' }, workdir ? other : project)
        const switchCheckout = create('Switch', { _tag: 'Branch', branch: 'feature' })
        const refused = yield* switchCheckout.pipe(Effect.flip)
        const before = yield* readCheckout(project)

        yield* execution.closeCommandSessions([id])

        yield* switchCheckout

        return { refused, before, after: yield* readCheckout(project) }
      }),
    ),
  )

  expect(observed.refused).toMatchObject({ _tag: 'WorkspaceError', reason: 'OpenRun' })
  expect(observed.before.branch).toBe('main')
  expect(observed.after.branch).toBe('feature')
})

test('a switch prevents a command from starting in its checkout from another project', async () => {
  const events = await Effect.runPromise(
    archiveScenario([waitingCommand('target'), answered], ({ project, other, create, database }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const execution = yield* ThreadExecution

        yield* fs.symlink(project, join(other, 'target'))

        yield* execution.checkout.reserveSwitch(project, yield* ThreadCatalog)

        const id = yield* create('During switch', { _tag: 'Current' }, other)

        return yield* savedEvents(database, id)
      }),
    ),
  )

  expect(events.some((event) => event._tag === 'CommandSessionOpened')).toBe(false)

  expect(events.find((event) => event._tag === 'ToolCallFinished' && event.nested)).toMatchObject({
    outcome: { _tag: 'Failed' },
  })
})

test('records the archive time only after acquiring the worktree lock', async () => {
  await Effect.runPromise(
    archiveScenario([answered], ({ create, database }) =>
      Effect.gen(function* () {
        const id = yield* create('Lock', { _tag: 'NewWorktree', base: 'main' })
        const catalog = yield* ThreadCatalog
        const worktrees = yield* WorktreeReclaim
        const attempted = yield* Deferred.make<void>()
        const signal = Deferred.succeed(attempted, undefined)

        const archive = ThreadArchive.use((service) => service.archive(id)).pipe(
          Effect.provide(threadArchiveLayer(database)),
          Effect.provideService(WorktreeReclaim, {
            ...worktrees,
            exclusive: (work) => signal.pipe(Effect.andThen(worktrees.exclusive(work))),
            reclaim: (thread) => signal.pipe(Effect.andThen(worktrees.reclaim(thread))),
          }),
        )

        const pending = yield* worktrees.exclusive(
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(archive)

            yield* Deferred.await(attempted)

            expect(Option.getOrThrow(yield* catalog.find(id)).archivedAt).toBeNull()

            return fiber
          }),
        )

        yield* Fiber.join(pending)

        expect(Option.getOrThrow(yield* catalog.find(id)).archivedAt).toBeNumber()
      }),
    ),
  )
})

test('archiving removes a clean worktree with its ignored files and unarchiving restores it', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([answered], ({ project, create }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const archive = yield* ThreadArchive
        const execution = yield* ThreadExecution
        const reader = yield* WorkspaceReader

        const id = yield* create('Fix the login form', {
          _tag: 'NewWorktree',
          base: 'main',
          name: 'Fix/login.v2',
        })

        const cwd = yield* cwdOf(id)

        yield* git(project, ['tag', 'Fix/login.v2'])

        yield* fs.makeDirectory(join(cwd, 'node_modules'))

        yield* fs.writeFileString(join(cwd, 'node_modules', 'cache.js'), 'cached\n')

        const outcome = yield* archive.archive(id)
        const removed = !(yield* fs.exists(cwd))
        const branchKept = yield* branchExists(project, 'Fix/login.v2')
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
  expect(observed.restored).toEqual({ git: true, branch: 'Fix/login.v2' })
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

        yield* git(project, ['config', 'status.showUntrackedFiles', 'no'])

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

test('a busy worker lock prevents archive from settling a pause and reclaiming the worktree', async () => {
  const result = await Effect.runPromise(
    archiveScenario([answered], ({ create, database }) =>
      Effect.gen(function* () {
        const archive = yield* ThreadArchive
        const catalog = yield* ThreadCatalog
        const fs = yield* FileSystem.FileSystem
        const id = yield* create('Delegate work', { _tag: 'NewWorktree', base: 'main' })
        const cwd = yield* cwdOf(id)
        const worker = ThreadIds.make('paused-worker')
        const runId = RunId.make('paused-run')

        yield* catalog.prepareWorker(worker, id)

        yield* ThreadStore.use((store) =>
          store.appendBatch(worker, [
            { _tag: 'InputAccepted', inputId: InputId.make('task'), runId },
            { _tag: 'RunPaused', runId, reason: 'StreamFailed', message: 'Lost.' },
          ]),
        ).pipe(Effect.provide(ThreadStore.sqlite(database)))

        const refused = yield* withThreadLock(database, worker, Effect.flip(archive.archive(id)))
        const before = (yield* savedEvents(database, worker)).at(-1)
        const kept = yield* fs.exists(cwd)
        const removed = yield* archive.archive(id)

        yield* archive.unarchive(id)

        return { refused, before, kept, removed, restored: yield* fs.exists(cwd) }
      }),
    ),
  )

  expect(result.refused).toMatchObject({ _tag: 'WorkspaceError', reason: 'Busy' })
  expect(result.before).toMatchObject({ _tag: 'RunPaused' })
  expect(result.kept).toBe(true)
  expect(result.removed).toMatchObject({ _tag: 'Removed' })
  expect(result.restored).toBe(true)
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

const servedScenario = <A, E>(
  use: (fixture: {
    readonly rpc: Effect.Success<ReturnType<typeof workspaceClient>>
    readonly url: URL
    readonly project: string
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope | ThreadCatalog>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-archive-rpc-' })
    const project = yield* gitProject(fs, 'harness-repo-')
    const root = join(directory, 'worktrees')
    const database = join(directory, 'threads.sqlite')
    const provider = scriptedProvider([answered, answered])
    const catalogContext = yield* Layer.build(threadCatalogLayer(database))
    const catalog = Layer.succeedContext(catalogContext)

    yield* Context.get(catalogContext, ThreadCatalog).addProject(project)

    const reclaim = Layer.succeedContext(
      yield* Layer.build(
        worktreeReclaimLayer(() => root).pipe(Layer.provide([catalog, BunServices.layer])),
      ),
    )

    const commands = Layer.mergeAll(catalog, reclaim, BunServices.layer)

    const { url } = yield* serveWorkspace({
      port: 0,
      token: access,
      workspace: localWorkspace(database),
      folders: localProjectFolders([]).pipe(Layer.provide([catalog, BunServices.layer])),
      execution: threadExecutionLayer(database, () => provider.layer, catalog).pipe(
        Layer.provide(BunServices.layer),
      ),
      creation: threadCreationLayer(
        () => provider.layer,
        () => root,
        directory,
      ).pipe(Layer.provide(commands)),
      archive: threadArchiveLayer(database).pipe(Layer.provide(commands)),
      deletion: threadDeletionLayer(database).pipe(Layer.provide(commands)),
    })

    return yield* use({ rpc: yield* workspaceClient(url), url, project }).pipe(
      Effect.provide(catalog),
    )
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds'))

const settled = (url: URL, id: ThreadId) =>
  watch(url, id).pipe(
    Stream.filter(({ status }) => status === 'Done'),
    Stream.runHead,
  )

test('orders archive and Undo receipts against the live workspace even when both finish before watching', async () => {
  const result = await Effect.runPromise(
    servedScenario(({ rpc, url, project }) =>
      Effect.gen(function* () {
        const id = yield* rpc.CreateThread({
          inputId: InputId.make('archive-receipt'),
          text: 'Archive later',
          project,
          checkout: { _tag: 'Current' },
          model: 'stub',
          thinking: 'low',
          speed: 'standard',
        })

        yield* settled(url, id)

        const archived = yield* rpc.ArchiveThread({ id, withRevision: true })
        const undone = yield* rpc.UnarchiveThread({ id, withRevision: true })

        const snapshot = yield* workspaceStream(url, (live) =>
          live.WatchWorkspace(undefined, {
            headers: { authorization: `Bearer ${Redacted.value(access)}` },
          }),
        ).pipe(Stream.runHead, Effect.map(Option.getOrThrow))

        return {
          archived: 'revision' in archived ? archived.revision : 0,
          undone: undone ?? 0,
          snapshot,
        }
      }),
    ),
  )

  expect(result.archived).toBeGreaterThan(0)
  expect(result.undone).toBeGreaterThan(result.archived)
  expect(result.snapshot.archiveRevision).toBe(result.undone)
  expect(result.snapshot.threads.map(({ archivedAt }) => archivedAt)).toEqual([undefined])
})

test('a reply over SubmitThreadInput reopens an archived thread, and a retry of saved input does not', async () => {
  const observed = await Effect.runPromise(
    servedScenario(({ rpc, url, project }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const first = InputId.make('first')

        const id = yield* rpc.CreateThread({
          inputId: first,
          text: 'Resume later',
          project,
          checkout: { _tag: 'NewWorktree', base: 'main' },
          model: 'stub',
          thinking: 'low',
          speed: 'standard',
        })

        yield* settled(url, id)

        const cwd = yield* cwdOf(id)
        const archived = yield* rpc.ArchiveThread({ id })
        const retried = yield* rpc.SubmitThreadInput({ id, inputId: first, text: 'Resume later' })

        const afterRetry = {
          branches: yield* localBranches(project),
          archivedAt: (yield* rpc.GetThread({ id })).archivedAt,
          checkout: yield* fs.exists(cwd),
        }

        const replied = yield* rpc.SubmitThreadInput({
          id,
          inputId: InputId.make('reply'),
          text: 'Continue.',
        })

        const restored = yield* readCheckout(cwd)
        const reopened = (yield* rpc.GetThread({ id })).archivedAt

        yield* watch(url, id).pipe(
          Stream.filter(
            ({ status, timeline }) =>
              status === 'Done' &&
              timeline.filter((entry) => entry._tag === 'Message' && entry.role === 'Assistant')
                .length === 2,
          ),
          Stream.runHead,
        )

        return { cwd, archived, retried, afterRetry, replied, restored, reopened }
      }),
    ),
  )

  expect(observed.archived).toEqual({ _tag: 'Removed', path: observed.cwd })
  expect(observed.retried).toBe(InputId.make('first'))
  expect(observed.afterRetry.archivedAt).toBeNumber()
  expect(observed.afterRetry.checkout).toBe(false)
  expect(observed.afterRetry.branches).toEqual(['main'])
  expect(observed.replied).toBe(InputId.make('reply'))
  expect(observed.restored).toEqual({ git: true, branch: 'harness/a7937b64b8ca' })
  expect(observed.reopened).toBeUndefined()
})

test('keeps a thread archived when Git cannot restore its worktree', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([answered], ({ project, create }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const archive = yield* ThreadArchive
        const reader = yield* WorkspaceReader

        const id = yield* create('Busy branch', {
          _tag: 'NewWorktree',
          base: 'main',
          name: 'harness/busy-branch',
        })

        const elsewhere = join(yield* fs.makeTempDirectoryScoped(), 'elsewhere')
        const outcome = yield* archive.archive(id)

        yield* git(project, ['worktree', 'add', '--quiet', elsewhere, 'harness/busy-branch'])

        const refused = yield* archive.unarchive(id).pipe(Effect.flip)
        const listed = yield* reader.readWorkspace()

        return { outcome, refused, archivedAt: listed.threads[0]?.archivedAt }
      }),
    ),
  )

  expect(observed.outcome).toMatchObject({ _tag: 'Removed' })
  expect(observed.refused).toMatchObject({ _tag: 'WorkspaceError', reason: 'Unavailable' })
  expect(observed.archivedAt).toBeNumber()
})

test('protects a reclaimed worktree path from new threads and foreign checkouts', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([answered, answered], ({ other, create }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const archive = yield* ThreadArchive
        const reader = yield* WorkspaceReader
        const first = yield* create('Fix the login form', { _tag: 'NewWorktree', base: 'main' })
        const cwd = yield* cwdOf(first)

        yield* archive.archive(first)

        const stale = yield* create('Reuse it', { _tag: 'Worktree', path: cwd }).pipe(Effect.flip)

        const foreign = yield* create(
          'Fix the login form!',
          { _tag: 'NewWorktree', base: 'main', name: basename(cwd) },
          other,
        )

        yield* fs.makeDirectory(cwd)

        const occupied = yield* archive.unarchive(first).pipe(Effect.flip)

        yield* fs.remove(cwd, { recursive: true })

        yield* archive.unarchive(first)

        return {
          cwd,
          stale,
          foreign: yield* cwdOf(foreign),
          occupied,
          restored: yield* readCheckout(cwd),
          threads: (yield* reader.readWorkspace()).threads.length,
          expected: `${cwd}-2`,
        }
      }),
    ),
  )

  expect(observed.stale).toMatchObject({ _tag: 'WorkspaceError', reason: 'NotFound' })
  expect(observed.foreign).toBe(observed.expected)
  expect(observed.occupied).toMatchObject({ _tag: 'WorkspaceError', reason: 'Unavailable' })
  expect(observed.restored).toEqual({ git: true, branch: 'harness/aaa4bfda2f46' })
  expect(observed.threads).toBe(2)
})

test('deleting a coordinator erases its workers and history and forces out its last worktree user', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([answered, answered], ({ project, database, forgotten, create }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const catalog = yield* ThreadCatalog
        const archive = yield* ThreadArchive
        const deletion = yield* ThreadDeletion
        const reader = yield* WorkspaceReader
        const first = yield* create('Shared work', { _tag: 'NewWorktree', base: 'main' })
        const cwd = yield* cwdOf(first)
        const second = yield* create('Second pass', { _tag: 'Worktree', path: cwd })
        const worker = ThreadIds.make('worker-of-second')

        yield* catalog.prepareWorker(worker, second)

        yield* git(cwd, ['switch', '--quiet', '--detach'])

        yield* git(cwd, [...commit, '--quiet', '--allow-empty', '--message', 'Detached work'])

        yield* fs.writeFileString(join(cwd, 'draft.txt'), 'Unsaved.\n')

        yield* archive.archive(second)

        const sharedImpact = yield* deletion.impact(first)
        const shared = yield* deletion.remove(first, sharedImpact)
        const draftKept = yield* fs.readFileString(join(cwd, 'draft.txt'))
        const dirtyImpact = yield* deletion.impact(second)
        const removed = yield* deletion.remove(second, dirtyImpact)
        const listed = yield* reader.readWorkspace()
        const history = yield* reader.GetThread({ id: second }).pipe(Effect.flip)
        const events = yield* savedEvents(database, second)

        return {
          cwd,
          sharedImpact,
          shared,
          draftKept,
          dirtyImpact,
          removed,
          gone: !(yield* fs.exists(cwd)),
          branchKept: yield* branchExists(project, 'harness/2ce9f9e9a932'),
          workerKept: Option.isSome(yield* catalog.find(worker)),
          listed: listed.threads.length,
          history,
          events: events.length,
          forgotten: forgotten.map((threads) => threads.toSorted()),
          expectedForgotten: [[first], [second, worker].toSorted()],
        }
      }),
    ),
  )

  expect(observed.sharedImpact).toEqual({
    revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
    workers: 0,
    worktree: { path: observed.cwd, state: 'Shared', losses: [] },
  })

  expect(observed.shared).toEqual({ _tag: 'Kept', path: observed.cwd, reason: 'Shared' })
  expect(observed.draftKept).toBe('Unsaved.\n')

  expect(observed.dirtyImpact).toEqual({
    revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
    workers: 1,
    worktree: {
      path: observed.cwd,
      state: 'Removable',
      losses: ['UncommittedChanges', 'UnreachableCommits'],
      changes: { paths: ['draft.txt'], remaining: 0 },
    },
  })

  expect(observed.removed).toEqual({ _tag: 'Removed', path: observed.cwd })
  expect(observed.gone).toBe(true)
  expect(observed.branchKept).toBe(true)
  expect(observed.workerKept).toBe(false)
  expect(observed.listed).toBe(0)
  expect(observed.history).toMatchObject({ _tag: 'WorkspaceError', reason: 'NotFound' })
  expect(observed.events).toBe(0)
  expect(observed.forgotten).toEqual(observed.expectedForgotten)
})

test('deleting asks again when the worktree gains work after the user confirmed', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([answered], ({ create }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const deletion = yield* ThreadDeletion
        const reader = yield* WorkspaceReader
        const id = yield* create('Late edit', { _tag: 'NewWorktree', base: 'main' })
        const cwd = yield* cwdOf(id)
        const confirmed = yield* deletion.impact(id)

        yield* fs.writeFileString(join(cwd, 'late.txt'), 'Written after the dialog.\n')

        const refused = yield* deletion.remove(id, confirmed).pipe(Effect.flip)
        const listed = yield* reader.readWorkspace()

        return {
          confirmed,
          refused,
          listed: listed.threads.length,
          late: yield* fs.readFileString(join(cwd, 'late.txt')),
        }
      }),
    ),
  )

  expect(observed.confirmed.worktree).toMatchObject({ state: 'Removable', losses: [] })
  expect(observed.refused).toMatchObject({ _tag: 'WorkspaceError', reason: 'DeletionChanged' })
  expect(observed.listed).toBe(1)
  expect(observed.late).toBe('Written after the dialog.\n')
})

test('deletion confirms the contents of changed files, not just the kind of loss', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([answered], ({ create }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const deletion = yield* ThreadDeletion
        const id = yield* create('Review edits', { _tag: 'NewWorktree', base: 'main' })
        const cwd = yield* cwdOf(id)
        const path = join(cwd, 'proposal.txt')

        yield* fs.writeFileString(path, 'old draft')

        const confirmed = yield* deletion.impact(id)

        yield* fs.writeFileString(path, 'new draft')

        const refused = yield* deletion.remove(id, confirmed).pipe(Effect.flip)
        const updated = yield* deletion.impact(id)

        return { refused, updated, draft: yield* fs.readFileString(path) }
      }),
    ),
  )

  expect(observed.refused).toMatchObject({ _tag: 'WorkspaceError', reason: 'DeletionChanged' })

  expect(observed.updated.worktree).toMatchObject({
    state: 'Removable',
    losses: ['UncommittedChanges'],
    changes: { paths: ['proposal.txt'], remaining: 0 },
  })

  expect(observed.draft).toBe('new draft')
})

test('deletion asks again when only the staged blob changes after confirmation', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([answered], ({ create }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const deletion = yield* ThreadDeletion
        const id = yield* create('Staged edits', { _tag: 'NewWorktree', base: 'main' })
        const cwd = yield* cwdOf(id)

        const stage = (content: string) =>
          Effect.gen(function* () {
            const blob = yield* git(cwd, ['hash-object', '-w', '--stdin'], content)

            yield* git(cwd, ['update-index', '--cacheinfo', '100644', blob, '.gitignore'])
          })

        const checkout = Effect.all({
          status: git(cwd, ['status', '--porcelain']),
          contents: fs.readFileString(join(cwd, '.gitignore')),
          staged: git(cwd, ['show', ':.gitignore']),
        })

        yield* stage('reviewed')

        const before = yield* checkout
        const confirmed = yield* deletion.impact(id)

        yield* stage('unreviewed')

        const refused = yield* deletion.remove(id, confirmed).pipe(Effect.flip)

        return { before, refused, after: yield* checkout }
      }),
    ),
  )

  expect(observed.before).toEqual({
    status: 'MM .gitignore',
    contents: 'node_modules/\n',
    staged: 'reviewed',
  })

  expect(observed.refused).toMatchObject({ _tag: 'WorkspaceError', reason: 'DeletionChanged' })
  expect(observed.after).toEqual({ ...observed.before, staged: 'unreviewed' })
})

test('a new run invalidates a deletion report even without a worktree', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([answered, answered], ({ create }) =>
      Effect.gen(function* () {
        const deletion = yield* ThreadDeletion
        const execution = yield* ThreadExecution
        const id = yield* create('First pass', { _tag: 'Current' })
        const confirmed = yield* deletion.impact(id)

        yield* execution.submit({ id, inputId: InputId.make('second-pass'), text: 'More work.' })

        yield* Stream.runDrain(execution.follow({ id, after: 0, resume: false }))

        return yield* deletion.remove(id, confirmed).pipe(Effect.flip)
      }),
    ),
  )

  expect(observed).toMatchObject({ _tag: 'WorkspaceError', reason: 'DeletionChanged' })
})

test('a thread in a worktree subdirectory keeps the entire checkout through archive and deletion', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([answered, answered], ({ create }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const catalog = yield* ThreadCatalog
        const archive = yield* ThreadArchive
        const deletion = yield* ThreadDeletion
        const id = yield* create('Nested users', { _tag: 'NewWorktree', base: 'main' })
        const cwd = yield* cwdOf(id)
        const nested = join(yield* fs.realPath(cwd), 'api')

        yield* fs.makeDirectory(nested)

        yield* catalog.addProject(nested)

        yield* create('Nested project', { _tag: 'Current' }, nested)

        const archived = yield* archive.archive(id)
        const impact = yield* deletion.impact(id)
        const removed = yield* deletion.remove(id, impact)

        return { archived, removed, kept: yield* fs.exists(nested) }
      }),
    ),
  )

  expect(observed.archived).toMatchObject({ _tag: 'Kept', reason: 'Shared' })
  expect(observed.removed).toMatchObject({ _tag: 'Kept', reason: 'Shared' })
  expect(observed.kept).toBe(true)
})

test('deleting keeps a linked checkout that a worktree path reaches through a symlink', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([], ({ project, root }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const catalog = yield* ThreadCatalog
        const deletion = yield* ThreadDeletion
        const outside = join(yield* fs.makeTempDirectoryScoped(), 'outside')

        yield* git(project, ['worktree', 'add', '--quiet', '-b', 'outside', outside, 'main'])

        yield* fs.writeFileString(join(outside, 'kept.txt'), 'Outside work.\n')

        yield* fs.makeDirectory(root, { recursive: true })

        const link = join(root, 'linked')

        yield* fs.symlink(outside, link)

        const id = yield* catalog.create({
          cwd: link,
          project,
          systemPrompt: '',
          model: 'stub',
          thinking: 'low',
          speed: 'standard',
        })

        const impact = yield* deletion.impact(id)
        const outcome = yield* deletion.remove(id, impact)

        return { link, impact, outcome, kept: yield* fs.readFileString(join(outside, 'kept.txt')) }
      }),
    ),
  )

  expect(observed.impact.worktree).toEqual({
    path: observed.link,
    state: 'Unavailable',
    losses: [],
  })

  expect(observed.outcome).toEqual({ _tag: 'Kept', path: observed.link, reason: 'Unavailable' })
  expect(observed.kept).toBe('Outside work.\n')
})

test('startup keeps a dirty worktree when migrating a legacy discard without a revision', async () => {
  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const project = yield* gitProject(fs, 'harness-repo-')
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-legacy-discard-' })
      const database = join(directory, 'threads.sqlite')
      const root = join(directory, 'worktrees')
      const path = join(root, 'legacy')
      const draft = join(path, 'draft.txt')

      yield* git(project, ['worktree', 'add', '--quiet', '-b', 'legacy', path, 'main'])

      yield* fs.writeFileString(draft, 'Unsaved work')

      yield* ThreadCatalog.use((catalog) => catalog.addProject(project)).pipe(
        Effect.provide(threadCatalogLayer(database)),
      )

      yield* Effect.promise(async () => {
        await using sql = new Bun.SQL({ adapter: 'sqlite', filename: database })

        await sql`ALTER TABLE discarded_worktrees DROP COLUMN revision`

        await sql`INSERT INTO discarded_worktrees (path, project, losses)
          VALUES (${path}, ${project}, '["UncommittedChanges"]')`
      })

      const services = yield* Layer.build(
        worktreeReclaimLayer(() => root).pipe(Layer.provideMerge(threadCatalogLayer(database))),
      )

      const { deletions } = Context.get(services, ThreadCatalog)
      const migrated = yield* deletions.pendingDiscards

      yield* Context.get(services, WorktreeReclaim).reclaimIdle

      return {
        path,
        project,
        migrated,
        pending: yield* deletions.pendingDiscards,
        draft: yield* fs.readFileString(draft),
      }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )

  expect(observed.migrated).toEqual([
    {
      path: observed.path,
      project: observed.project,
      losses: ['UncommittedChanges'],
      revision: null,
    },
  ])

  expect(observed.pending).toEqual([])
  expect(observed.draft).toBe('Unsaved work')
})

test('finishes at startup a worktree removal that a deletion saved, within the confirmed scope', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([answered, answered, answered], ({ project, create }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const catalog = yield* ThreadCatalog
        const reclaim = yield* WorktreeReclaim
        const clean = yield* create('Clean work', { _tag: 'NewWorktree', base: 'main' })
        const dirty = yield* create('Dirty work', { _tag: 'NewWorktree', base: 'main' })
        const cleanCwd = yield* cwdOf(clean)
        const dirtyCwd = yield* cwdOf(dirty)
        const edited = yield* create('New edits', { _tag: 'NewWorktree', base: 'main' })
        const editedCwd = yield* cwdOf(edited)
        const editedFile = join(editedCwd, 'draft.txt')

        yield* fs.writeFileString(editedFile, 'First draft')

        for (const [id, cwd] of [
          [clean, cleanCwd],
          [dirty, dirtyCwd],
          [edited, editedCwd],
        ] as const) {
          const members = yield* catalog.deletions.snapshot(id)
          const { pending } = yield* reclaim.planDiscard({ project, cwd }, [id])

          yield* catalog.deletions.remove(id, members, pending)
        }

        yield* fs.writeFileString(join(dirtyCwd, 'late.txt'), 'Unconfirmed.\n')

        yield* fs.writeFileString(editedFile, 'Later draft')

        yield* reclaim.reclaimIdle

        return {
          cleanGone: !(yield* fs.exists(cleanCwd)),
          branches: yield* localBranches(project),
          cleanOwnership: yield* catalog.branches.find(cleanCwd),
          dirtyKept: yield* fs.readFileString(join(dirtyCwd, 'late.txt')),
          editedKept: yield* fs.readFileString(editedFile),
          pending: yield* catalog.deletions.pendingDiscards,
        }
      }),
    ),
  )

  expect(observed.cleanGone).toBe(true)
  expect(observed.cleanOwnership).toEqual(Option.none())

  expect(observed.branches.toSorted()).toEqual([
    'harness/1bf544f59953',
    'harness/ea5d05b7ab0b',
    'main',
  ])

  expect(observed.dirtyKept).toBe('Unconfirmed.\n')
  expect(observed.editedKept).toBe('Later draft')
  expect(observed.pending).toEqual([])
})

test('a file created while a pending discard checks other files keeps the checkout', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([answered], ({ project, root, create }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const catalog = yield* ThreadCatalog
        const reclaim = yield* WorktreeReclaim
        const id = yield* create('Concurrent write', { _tag: 'NewWorktree', base: 'main' })
        const cwd = yield* cwdOf(id)
        const late = join(cwd, 'new.txt')

        yield* fs.writeFileString(join(cwd, 'initial.txt'), 'Reviewed')

        const { pending } = yield* reclaim.planDiscard({ project, cwd }, [id])
        const members = yield* catalog.deletions.snapshot(id)

        yield* catalog.deletions.remove(id, members, pending)

        yield* WorktreeReclaim.use((service) => service.reclaimIdle).pipe(
          Effect.provide(worktreeReclaimLayer(() => root)),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stream: (path, options) =>
              fs.stream(path, options).pipe(Stream.onEnd(fs.writeFileString(late, 'Not reviewed'))),
          }),
        )

        return yield* fs.readFileString(late)
      }),
    ),
  )

  expect(observed).toBe('Not reviewed')
})

test('discard keeps a linked worktree replaced with an identical copy during hashing', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([], ({ project, root }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const reclaim = yield* WorktreeReclaim
        const cwd = join(root, 'reviewed')
        const original = join(root, 'original')

        yield* git(project, ['worktree', 'add', '--quiet', '-b', 'reviewed', cwd, 'main'])

        const real = yield* fs.realPath(cwd)
        const draft = join(real, 'draft.txt')

        yield* fs.writeFileString(draft, 'Reviewed')

        const plan = yield* reclaim.planDiscard({ project, cwd }, [])
        const pending = yield* Effect.fromNullishOr(plan.pending)

        const replace = yield* Effect.cached(
          fs.rename(real, original).pipe(Effect.andThen(fs.copy(original, real)), Effect.orDie),
        )

        const outcome = yield* WorktreeReclaim.use((service) => service.discard(pending)).pipe(
          Effect.provide(worktreeReclaimLayer(() => root)),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            lstat: (path) =>
              path === draft ? Effect.andThen(replace, fs.lstat(path)) : fs.lstat(path),
          }),
        )

        return {
          outcome,
          original: yield* fs.exists(original),
          replacement: yield* fs.readFileString(draft).pipe(Effect.option),
        }
      }),
    ),
  )

  expect(observed.original).toBe(true)
  expect(observed.outcome).toMatchObject({ _tag: 'Kept', reason: 'Unavailable' })
  expect(observed.replacement).toEqual(Option.some('Reviewed'))
})

test('archive and deletion cannot discard modifications hidden from Git status', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([answered], ({ create }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const archive = yield* ThreadArchive
        const deletion = yield* ThreadDeletion
        const id = yield* create('Index flags', { _tag: 'NewWorktree', base: 'main' })
        const cwd = yield* cwdOf(id)

        yield* git(cwd, ['update-index', '--assume-unchanged', '.gitignore'])

        yield* fs.writeFileString(join(cwd, '.gitignore'), 'local change')

        const archived = yield* archive.archive(id)
        const impact = yield* deletion.impact(id)
        const removed = yield* deletion.remove(id, impact)

        return { archived, removed, saved: yield* fs.readFileString(join(cwd, '.gitignore')) }
      }),
    ),
  )

  expect(observed.archived).toMatchObject({ _tag: 'Kept', reason: 'Unavailable' })
  expect(observed.removed).toMatchObject({ _tag: 'Kept', reason: 'Unavailable' })
  expect(observed.saved).toBe('local change')
})

test('deleting refuses a thread whose run stays open and keeps its history', async () => {
  const observed = await Effect.runPromise(
    archiveScenario([], ({ create }) =>
      Effect.gen(function* () {
        const deletion = yield* ThreadDeletion
        const reader = yield* WorkspaceReader
        const id = yield* create('Failing work', { _tag: 'Current' })
        const impact = yield* deletion.impact(id)
        const refused = yield* deletion.remove(id, impact).pipe(Effect.flip)
        const listed = yield* reader.readWorkspace()

        return { refused, listed: listed.threads.length }
      }),
    ),
  )

  expect(observed.refused).toMatchObject({ _tag: 'WorkspaceError', reason: 'OpenRun' })
  expect(observed.listed).toBe(1)
})
