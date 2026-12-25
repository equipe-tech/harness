import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import type { IsolatedTask } from '@harness/agent-loop/task-checkouts'
import type { DelegatedTask } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, Fiber, FileSystem } from 'effect'

import { git } from './git-checkout.ts'
import { createThread, pollUntil, run, runShell, threadProject } from './scenario.test-utils.ts'
import { taskRefs } from './task-snapshot.ts'
import { makeTaskWorktrees } from './task-worktrees.ts'
import type { TaskWorktrees } from './task-worktrees.ts'
import { commit } from './worktree-placement.fixture.ts'

const binary = new Uint8Array([0, 1, 2, 3, 0, 255])
const changedBinary = new Uint8Array([0, 9, 2, 3, 0, 254, 7])

const write = (root: string, files: Readonly<Record<string, string | Uint8Array>>) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    Effect.forEach(
      Object.entries(files),
      ([name, content]) =>
        fs
          .makeDirectory(join(root, name, '..'), { recursive: true })
          .pipe(
            Effect.andThen(
              typeof content === 'string'
                ? fs.writeFileString(join(root, name), content)
                : fs.writeFile(join(root, name), content),
            ),
          ),
      { discard: true },
    ),
  )

const read = (root: string, name: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readFileString(join(root, name)).pipe(Effect.orElseSucceed(() => null)),
  )

const initial = {
  '.gitignore': 'ignored/\n',
  'a.txt': 'one\ntwo\nthree\n',
  'sub/b.txt': 'bee\n',
  'bin.dat': binary,
  'old.txt': 'the content that moves\n',
  'gone.txt': 'delete me\n',
  'notes.txt': 'notes\n',
}

const isolatedTaskOf = (coordinator: ThreadId, name: string): IsolatedTask => ({
  coordinator,
  worker: ThreadId.make(name),
  runId: RunId.make('run'),
  toolCallId: ToolCallId.make(`task-${name}`),
})

const fixture = Effect.gen(function* () {
  const project = yield* threadProject
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.realPath(project.cwd)
  const home = join(yield* fs.realPath(project.directory), 'home')

  const checkouts = yield* makeTaskWorktrees(
    project.database,
    threadCatalogLayer(project.database),
    home,
    () => Effect.void,
  )

  yield* git(root, ['init', '--quiet', '--initial-branch=main'])

  yield* write(root, initial)

  const committed = git(root, ['add', '-A']).pipe(
    Effect.andThen(git(root, [...commit, '--quiet', '-m', 'initial'])),
  )

  const threadAt = (cwd: string) => createThread(project.database, cwd)

  const record = (task: IsolatedTask, isolation: { readonly base?: string }) =>
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const { coordinator, runId, toolCallId, worker } = task

      yield* store.appendBatch(coordinator, [
        {
          _tag: 'TaskDelegated',
          runId,
          toolCallId,
          worker,
          task: worker,
          isolation,
        },
      ])

      const saved = (yield* store.read(coordinator)).findLast(
        (event): event is DelegatedTask => event._tag === 'TaskDelegated',
      )

      return yield* Effect.fromNullishOr(saved)
    }).pipe(Effect.provide(ThreadStore.sqlite(project.database)))

  const delegate = (coordinator: ThreadId, name: string) =>
    Effect.gen(function* () {
      const task = isolatedTaskOf(coordinator, name)

      const base = yield* checkouts.snapshot(task)

      const delegated = yield* record(task, { base })

      yield* checkouts.begin(coordinator, delegated, delegated)

      const { cwd } = yield* checkouts.place(coordinator, task.worker)

      return { task, base, cwd, worktree: join(home, '.harness/task-worktrees/project', name) }
    })

  const report = (task: IsolatedTask) =>
    checkouts.finish(task, false).pipe(Effect.map(({ text }) => text))

  const told = (task: IsolatedTask) =>
    checkouts.finish(task, false).pipe(
      Effect.tap(({ confirm }) => confirm),
      Effect.map(({ text }) => text),
    )

  const next = (previous: IsolatedTask, name: string) =>
    Effect.gen(function* () {
      const task = { ...previous, toolCallId: ToolCallId.make(name) }
      const delegated = yield* record(task, {})

      yield* checkouts.begin(task.coordinator, delegated, delegated)

      return task
    })

  return {
    ...project,
    fs,
    root,
    home,
    checkouts,
    committed,
    threadAt,
    record,
    delegate,
    report,
    told,
    next,
  }
})

const integrate = (report: string, cwd: string) =>
  runShell(report.split('\n').find((line) => line.startsWith('git diff ')) ?? 'false', cwd)

const coordinatorState = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return {
      index: Buffer.from(yield* fs.readFile(join(root, '.git/index'))).toString('base64'),
      head: yield* fs.readFileString(join(root, '.git/HEAD')),
      config: yield* fs.readFileString(join(root, '.git/config')),
      refs: yield* git(root, ['for-each-ref', 'refs/heads', 'refs/stash', 'refs/tags']),
      files: yield* Effect.forEach(
        ['a.txt', 'sub/b.txt', 'new.txt', 'gone.txt', 'ignored/secret', 'staged.txt'],
        (name) => read(root, name),
      ),
    }
  })

test('snapshots tracked, staged, and untracked content and leaves the checkout unchanged', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, root, id, committed, delegate } = yield* fixture

      yield* committed

      yield* write(root, { 'a.txt': 'stashed\n' })

      yield* git(root, ['-c', 'user.name=F', '-c', 'user.email=f@example.com', 'stash'])

      yield* write(root, {
        'a.txt': 'one\ntwo\nedited\n',
        'staged.txt': 'staged\n',
        'new.txt': 'untracked\n',
        'ignored/secret': 'secret\n',
      })

      yield* git(root, ['add', 'staged.txt'])

      yield* fs.remove(join(root, 'gone.txt'))

      const before = yield* coordinatorState(root)
      const { task, base, worktree } = yield* delegate(id, 'first')

      expect(yield* coordinatorState(root)).toEqual(before)

      expect((yield* git(root, ['ls-tree', '-r', '--name-only', base])).split('\n')).toEqual([
        '.gitignore',
        'a.txt',
        'bin.dat',
        'new.txt',
        'notes.txt',
        'old.txt',
        'staged.txt',
        'sub/b.txt',
      ])

      expect(yield* read(worktree, 'a.txt')).toBe('one\ntwo\nedited\n')
      expect(yield* read(worktree, 'ignored/secret')).toBeNull()

      expect(yield* git(root, ['for-each-ref', '--format=%(refname)', 'refs/harness'])).toStartWith(
        `refs/harness/tasks/${task.worker}/`,
      )
    }),
  )
})

test.each([
  ['the repository root', '', true],
  ['a subdirectory', 'sub', true],
  ['a repository without a commit', '', false],
])('integrates a worker result with the printed command from %s', async (_name, prefix, born) => {
  await run(
    Effect.gen(function* () {
      const { fs, root, id, committed, threadAt, delegate, report: finished } = yield* fixture

      if (born) {
        yield* committed
      }

      yield* write(root, { 'a.txt': 'one\ntwo\nbefore the snapshot\n' })

      const coordinator = prefix === '' ? id : yield* threadAt(join(root, prefix))
      const { task, cwd, worktree } = yield* delegate(coordinator, 'worker')

      expect(cwd).toBe(join(worktree, prefix))

      yield* write(worktree, {
        'a.txt': 'ONE\ntwo\nbefore the snapshot\n',
        'sub/b.txt': 'bee, edited by the worker\n',
        'bin.dat': changedBinary,
        'moved/new.txt': 'the content that moves\n',
      })

      yield* fs.remove(join(worktree, 'old.txt'))

      yield* fs.remove(join(worktree, 'gone.txt'))

      yield* write(root, { 'notes.txt': 'edited after the snapshot\n' })

      const report = yield* finished(task)

      expect(report).toContain('Changed files (6):')
      expect(report.indexOf('git diff ')).toBeLessThan(report.indexOf('Changed files'))

      expect(report).toContain(
        'If it fails, run git status before you continue, because some files can already be changed or deleted.',
      )

      expect(yield* read(root, 'a.txt')).toBe('one\ntwo\nbefore the snapshot\n')

      expect(yield* integrate(report, join(root, prefix))).toEqual({ code: 0, stderr: '' })

      expect(
        yield* Effect.forEach(
          ['a.txt', 'sub/b.txt', 'moved/new.txt', 'old.txt', 'gone.txt', 'notes.txt'],
          (name) => read(root, name),
        ),
      ).toEqual([
        'ONE\ntwo\nbefore the snapshot\n',
        'bee, edited by the worker\n',
        'the content that moves\n',
        null,
        null,
        'edited after the snapshot\n',
      ])

      expect(yield* fs.readFile(join(root, 'bin.dat'))).toEqual(changedBinary)
    }),
  )
})

test('keeps two workers that edit one file apart from each other and from the checkout', async () => {
  await run(
    Effect.gen(function* () {
      const { root, id, committed, delegate, report: finished } = yield* fixture

      yield* committed

      const first = yield* delegate(id, 'first')
      const second = yield* delegate(id, 'second')

      yield* write(first.worktree, { 'a.txt': 'first\n' })

      yield* write(second.worktree, { 'a.txt': 'second\n' })

      expect(yield* read(first.worktree, 'a.txt')).toBe('first\n')
      expect(yield* read(root, 'a.txt')).toBe(initial['a.txt'])

      yield* finished(first.task)

      const report = yield* finished(second.task)

      expect(yield* integrate(report, root)).toEqual({ code: 0, stderr: '' })
      expect(yield* read(root, 'a.txt')).toBe('second\n')
      expect(yield* git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main')
      expect(yield* git(root, ['rev-list', '--count', 'HEAD'])).toBe('1')
    }),
  )
})

test('saves one result when the same task finishes twice', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, root, id, committed, delegate, report } = yield* fixture

      yield* committed

      const { task, worktree } = yield* delegate(id, 'worker')

      yield* write(worktree, { 'a.txt': 'saved\n' })

      const first = yield* report(task)
      const saved = yield* git(root, ['for-each-ref', 'refs/harness'])

      yield* write(worktree, { 'a.txt': 'written after the result\n' })

      const second = yield* report(task)

      expect(second).toBe(first)
      expect(yield* git(root, ['for-each-ref', 'refs/harness'])).toBe(saved)

      yield* fs.remove(worktree, { recursive: true })

      expect(yield* report(task)).toBe(first)
    }),
  )
})

test('reports the path and the reason when a result cannot be saved', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, id, committed, delegate, report: finished } = yield* fixture

      yield* committed

      const { task, worktree } = yield* delegate(id, 'worker')

      yield* fs.writeFileString(
        join(yield* git(worktree, ['rev-parse', '--git-dir']), 'index.lock'),
        '',
      )

      const report = yield* finished(task)

      expect(report).toStartWith('Could not save the result of worker worker: ')
      expect(report).toContain('index.lock')
      expect(report).toEndWith(`Its files are in ${worktree}.`)
    }),
  )
})

test('saves closed work at start and removes the worktree of an archived coordinator', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, root, database, id, committed, delegate, checkouts } = yield* fixture

      yield* committed

      const { task, worktree } = yield* delegate(id, 'worker')

      yield* write(worktree, { 'partial.txt': 'partial\n' })

      const { runId, toolCallId, worker } = task
      const again = ToolCallId.make('again')

      yield* Effect.flatMap(ThreadStore, (store) =>
        store.appendBatch(id, [
          { _tag: 'TaskFinished', runId, toolCallId },
          {
            _tag: 'TaskDelegated',
            runId,
            toolCallId: again,
            worker,
            task: 'again',
            isolation: {},
          },
          { _tag: 'TaskFinished', runId, toolCallId: again },
          { _tag: 'RunCancelled', runId },
        ]),
      ).pipe(Effect.provide(ThreadStore.sqlite(database)))

      yield* checkouts.recover

      const [result = ''] = (yield* git(root, [
        'for-each-ref',
        '--format=%(refname)',
        'refs/harness',
      ]))
        .split('\n')
        .filter((ref) => ref.endsWith('/result'))

      expect(yield* git(root, ['show', `${result}:partial.txt`])).toBe('partial')
      expect(yield* fs.exists(worktree)).toBe(true)

      yield* Effect.flatMap(ThreadCatalog, (catalog) => catalog.archives.archive(id, 1)).pipe(
        Effect.provide(threadCatalogLayer(database)),
      )

      yield* checkouts.recover

      expect(yield* fs.exists(worktree)).toBe(false)
      expect(yield* git(root, ['show', `${result}:partial.txt`])).toBe('partial')
    }),
  )
})

test('adds at most eight worktrees at once for all coordinators of one repository', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, root, directory, committed, threadAt, delegate } = yield* fixture
      const adding = join(directory, 'adding')
      const release = join(directory, 'release')
      const counts = join(directory, 'counts')
      const hook = join(root, '.git/hooks/post-checkout')

      yield* committed

      yield* fs.makeDirectory(adding)

      yield* write(root, {
        '.git/hooks/post-checkout': `#!/bin/sh
touch '${adding}'/$$
ls '${adding}' | wc -l >> '${counts}'
until [ -e '${release}' ]; do sleep 0.02; done
rm '${adding}'/$$
`,
      })

      yield* fs.chmod(hook, 0o755)

      const coordinators = yield* Effect.forEach([1, 2, 3], () => threadAt(root))

      const setups = yield* Effect.forEach(
        coordinators.flatMap((coordinator, index) =>
          [1, 2, 3, 4].map((worker) => ({ coordinator, name: `worker-${index}-${worker}` })),
        ),
        ({ coordinator, name }) => delegate(coordinator, name),
        { concurrency: 'unbounded' },
      ).pipe(Effect.forkChild)

      yield* pollUntil(fs.readDirectory(adding), ({ length }) => length >= 8)

      yield* fs.writeFileString(release, '')

      const worktrees = yield* Fiber.join(setups)

      const files = yield* Effect.forEach(worktrees, ({ worktree }) => read(worktree, 'a.txt'))
      const peaks = (yield* fs.readFileString(counts)).trim().split('\n').map(Number)

      expect(files).toEqual(Array.from({ length: 12 }, () => initial['a.txt']))
      expect(peaks).toHaveLength(12)
      expect(Math.max(...peaks)).toBe(8)
    }),
  )
})

test('gives the worker its worktree when a post-checkout hook fails', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, root, id, committed, delegate } = yield* fixture

      yield* committed

      yield* write(root, { '.git/hooks/post-checkout': '#!/bin/sh\nexit 1\n' })

      yield* fs.chmod(join(root, '.git/hooks/post-checkout'), 0o755)

      const { worktree } = yield* delegate(id, 'worker')

      expect(yield* read(worktree, 'a.txt')).toBe(initial['a.txt'])
    }),
  )
})

test('keeps the files of a worktree that lost its Git link and says how to start again', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, id, committed, record, delegate, checkouts, report } = yield* fixture

      yield* committed

      const { task, worktree } = yield* delegate(id, 'worker')

      yield* write(worktree, { 'partial.txt': 'partial\n' })

      yield* fs.remove(join(worktree, '.git'))

      expect(yield* report(task)).toBe(
        `Could not save the result of worker worker: The worktree ${worktree} lost its .git file. Its files are in ${worktree}.`,
      )

      const again = yield* record({ ...task, toolCallId: ToolCallId.make('again') }, {})

      expect(yield* Effect.flip(checkouts.begin(id, again, again))).toBeDefined()

      yield* Effect.flip(checkouts.begin(id, again, again))

      expect(yield* checkouts.begin(id, again, again)).toBe(false)

      expect(yield* checkouts.startFailure({ ...task, toolCallId: again.toolCallId })).toEndWith(
        `\nThe directory ${worktree} holds the worker's files. Move it aside first, then call message_worker to try again.`,
      )

      expect(yield* read(worktree, 'partial.txt')).toBe('partial\n')

      yield* fs.rename(worktree, `${worktree}-aside`)

      const retried = yield* record({ ...task, toolCallId: ToolCallId.make('retried') }, {})

      expect(yield* checkouts.begin(id, retried, retried)).toBe(true)
    }),
  )
})

test('keeps the work of an unsaved result in the command of a later task', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, id, committed, delegate, next, told } = yield* fixture

      yield* committed

      const { task, worktree } = yield* delegate(id, 'worker')

      yield* write(worktree, { 'partial.txt': 'partial\n' })

      const lock = join(yield* git(worktree, ['rev-parse', '--git-dir']), 'index.lock')

      yield* fs.writeFileString(lock, '')

      const second = yield* next(task, 'second')

      expect(yield* told(second)).toStartWith('Could not save the result of worker worker: ')

      yield* fs.remove(lock)

      expect(yield* told(yield* next(second, 'third'))).toContain(
        'Changed files (1):\nA partial.txt',
      )
    }),
  )
})

test('gives the next command every change that no recorded reply reported', async () => {
  await run(
    Effect.gen(function* () {
      const { root, id, committed, delegate, next, report, told, checkouts } = yield* fixture

      yield* committed

      const { task, base, worktree } = yield* delegate(id, 'worker')

      yield* write(worktree, { 'partial.txt': 'partial\n' })

      expect(yield* report(task)).toContain('Changed files (1):\nA partial.txt')

      const second = yield* next(task, 'second')
      const start = yield* git(worktree, ['rev-parse', 'HEAD'])

      const note = `Replace ${base} with ${start} in it only if every one of these earlier changes is already in your checkout`

      expect(yield* checkouts.describe(second)).toContain(note)

      yield* write(worktree, { 'more.txt': 'more\n' })

      const both = yield* told(second)

      expect(both).toContain('Changed files (2):\nA more.txt\nA partial.txt')
      expect(both).toContain(note)

      expect(yield* integrate(both, root)).toEqual({ code: 0, stderr: '' })

      const third = yield* next(second, 'third')

      yield* write(worktree, { 'third.txt': 'third\n' })

      const only = yield* told(third)

      expect(only).toContain('Changed files (1):\nA third.txt')
      expect(only).not.toContain('earlier tasks')
    }),
  )
})

test('reports a failed save, not an unchanged worktree, when the worktree is gone', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, id, committed, delegate, report } = yield* fixture

      yield* committed

      const { task, worktree } = yield* delegate(id, 'worker')

      yield* write(worktree, { 'partial.txt': 'partial\n' })

      yield* fs.remove(worktree, { recursive: true })

      expect(yield* report(task)).toBe(
        `Could not save the result of worker worker: The worktree ${worktree} is gone.`,
      )
    }),
  )
})

test('lists every earlier file that the replacement of the base would leave out', async () => {
  await run(
    Effect.gen(function* () {
      const { id, committed, delegate, next, report, checkouts } = yield* fixture

      yield* committed

      const { task, base, worktree } = yield* delegate(id, 'worker')

      yield* write(worktree, { 'one.txt': 'one\n' })

      const second = yield* next(task, 'second')

      yield* write(worktree, { 'two.txt': 'two\n' })

      const third = yield* next(second, 'third')
      const start = yield* git(worktree, ['rev-parse', 'HEAD'])
      const earlier = `Earlier changes (2), all listed by git diff --name-status ${base} ${start}:\nA one.txt\nA two.txt`

      expect(yield* checkouts.describe(third)).toContain(earlier)

      yield* write(worktree, { 'three.txt': 'three\n' })

      const reply = yield* report(third)

      expect(reply).toContain('do not run the command unchanged')
      expect(reply).toContain(earlier)
      expect(reply.indexOf('git diff --binary')).toBeLessThan(reply.indexOf(earlier))
    }),
  )
})

test('keeps a file written after a reply through an archive, a restart, and the next task', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, database, id, committed, delegate, next, told, checkouts } = yield* fixture

      yield* committed

      const { task, worktree } = yield* delegate(id, 'worker')

      yield* write(worktree, { 'a.txt': 'replied\n' })

      yield* told(task)

      yield* write(worktree, { 'late.txt': 'late\n' })

      yield* finishRun(database, task)

      yield* Effect.flatMap(ThreadCatalog, (catalog) => catalog.archives.archive(id, 1)).pipe(
        Effect.provide(threadCatalogLayer(database)),
      )

      yield* checkouts.release(id)

      expect(yield* fs.exists(worktree)).toBe(false)

      yield* checkouts.recover

      const second = yield* next(task, 'second')

      expect(yield* read(worktree, 'late.txt')).toBe('late\n')
      expect(yield* checkouts.describe(second)).toContain('\nA late.txt')
    }),
  )
})

const finishRun = (database: string, { coordinator, runId, toolCallId }: IsolatedTask) =>
  Effect.flatMap(ThreadStore, (store) =>
    store.appendBatch(coordinator, [
      { _tag: 'TaskFinished', runId, toolCallId },
      { _tag: 'RunCancelled', runId },
    ]),
  ).pipe(Effect.provide(ThreadStore.sqlite(database)))

const starts = (checkouts: TaskWorktrees, task: DelegatedTask, coordinator: ThreadId) =>
  Effect.forEach([1, 2, 3, 4], () =>
    checkouts
      .begin(coordinator, task, task)
      .pipe(Effect.match({ onFailure: () => 'retry', onSuccess: String })),
  )

const bounded = ['retry', 'retry', 'false', 'false']

const registered = (root: string) =>
  git(root, ['worktree', 'list', '--porcelain']).pipe(
    Effect.map((list) => list.split('\n').filter((line) => line.startsWith('worktree '))),
  )

test.each([
  [
    'a link to the coordinator checkout',
    (worktree: string, root: string) =>
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.remove(worktree, { recursive: true }).pipe(Effect.andThen(fs.symlink(root, worktree))),
      ),
  ],
  [
    'the Git link of another worker',
    (worktree: string) =>
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs
          .readFileString(join(worktree, '../other/.git'))
          .pipe(Effect.flatMap((link) => fs.writeFileString(join(worktree, '.git'), link))),
      ),
  ],
  [
    'an old Git link to its worktree that has moved',
    (worktree: string, root: string) =>
      Effect.gen(function* () {
        const link = yield* Effect.flatMap(FileSystem.FileSystem, (fs) =>
          fs.readFileString(join(worktree, '.git')),
        )

        yield* git(root, ['worktree', 'move', worktree, `${worktree}-moved`])

        yield* write(worktree, { '.git': link })
      }),
  ],
])('refuses a worktree path that holds %s, and changes nothing there', async (_name, replace) => {
  await run(
    Effect.gen(function* () {
      const { database, fs, root, id, committed, delegate, record, report, checkouts } =
        yield* fixture

      yield* committed

      const other = yield* delegate(id, 'other')
      const { task, worktree } = yield* delegate(id, 'worker')

      yield* replace(worktree, root)

      yield* write(root, { 'a.txt': 'staged by the user\n', 'untracked.txt': 'mine\n' })

      yield* git(root, ['add', 'a.txt'])

      const state = Effect.all([
        coordinatorState(root),
        git(root, ['for-each-ref', 'refs/harness/tasks/worker']),
        read(worktree, 'a.txt'),
      ])

      const otherIndex = fs.readFile(join(root, '.git/worktrees/other/index'))
      const before = yield* state
      const borrowed = yield* otherIndex

      const unsaved = yield* report(task)

      expect(unsaved).toStartWith('Could not save the result of worker worker: ')
      expect(unsaved).toEndWith('that Harness created for this worker.')
      expect(yield* state).toEqual(before)
      expect(yield* otherIndex).toEqual(borrowed)

      yield* finishRun(database, task)

      yield* finishRun(database, other.task)

      const again = yield* record({ ...task, toolCallId: ToolCallId.make('again') }, {})

      yield* checkouts.release(id)

      expect(yield* starts(checkouts, again, id)).toEqual(bounded)
      expect(yield* state).toEqual(before)
    }),
  )
})

test.each([
  ['loose files', (path: string) => write(path, { 'precious.txt': 'precious\n' }), 'precious\n'],
  [
    'a worktree that someone else added',
    (path: string, root: string) =>
      git(root, ['worktree', 'add', '--quiet', '--detach', path, 'HEAD']).pipe(
        Effect.andThen(write(path, { 'precious.txt': 'precious\n' })),
      ),
    'precious\n',
  ],
  [
    'a link to another directory',
    (path: string) =>
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.makeDirectory(`${path}-target`).pipe(Effect.andThen(fs.symlink(`${path}-target`, path))),
      ),
    null,
  ],
])(
  'never removes or fills %s at the path of a removed worktree',
  async (_name, occupy, precious) => {
    await run(
      Effect.gen(function* () {
        const { database, fs, root, id, committed, delegate, record, checkouts } = yield* fixture

        yield* committed

        const { task, worktree } = yield* delegate(id, 'worker')

        yield* finishRun(database, task)

        yield* checkouts.release(id)

        expect(yield* fs.exists(worktree)).toBe(false)

        yield* occupy(worktree, root)

        const held = yield* fs.readDirectory(worktree)
        const next = { ...task, toolCallId: ToolCallId.make('again') }

        expect(yield* starts(checkouts, yield* record(next, {}), id)).toEqual(bounded)
        expect(yield* fs.readDirectory(worktree)).toEqual(held)
        expect(yield* read(worktree, 'precious.txt')).toBe(precious)
        expect(yield* checkouts.startFailure(next)).toContain(`Move what is at ${worktree} aside`)
      }),
    )
  },
)

test.each([
  ['', (_lock: string) => Effect.void],
  [
    ' while its index is locked',
    (lock: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.writeFileString(lock, '')),
  ],
])('returns a saved result without touching the index%s', async (_name, hold) => {
  await run(
    Effect.gen(function* () {
      const { fs, id, committed, delegate, report } = yield* fixture

      yield* committed

      const { task, worktree } = yield* delegate(id, 'worker')

      yield* write(worktree, { 'a.txt': 'result\n' })

      const first = yield* report(task)

      yield* write(worktree, { 'a.txt': 'staged by the user\n', 'later.txt': 'later\n' })

      yield* git(worktree, ['add', 'a.txt'])

      const directory = yield* git(worktree, ['rev-parse', '--absolute-git-dir'])

      yield* hold(join(directory, 'index.lock'))

      const index = yield* fs.readFile(join(directory, 'index'))

      expect(yield* report(task)).toBe(first)
      expect(yield* fs.readFile(join(directory, 'index'))).toEqual(index)
    }),
  )
})

test.each([
  [
    'finishes moving HEAD to a result that was saved before a crash',
    (_worktree: string) => Effect.void,
    'HEAD',
  ],
  [
    'leaves HEAD alone when the index no longer holds the saved result',
    (worktree: string) =>
      write(worktree, { 'a.txt': 'staged by the user\n' }).pipe(
        Effect.andThen(git(worktree, ['add', 'a.txt'])),
      ),
    'HEAD^',
  ],
])('%s', async (_name, stage, expected) => {
  await run(
    Effect.gen(function* () {
      const { id, committed, delegate, report } = yield* fixture

      yield* committed

      const { task, worktree } = yield* delegate(id, 'worker')

      yield* write(worktree, { 'a.txt': 'result\n' })

      yield* report(task)

      const kept = yield* git(worktree, ['rev-parse', expected])
      const parent = yield* git(worktree, ['rev-parse', 'HEAD^'])

      yield* git(worktree, ['update-ref', '--no-deref', 'HEAD', parent])

      yield* stage(worktree)

      yield* report(task)

      expect(yield* git(worktree, ['rev-parse', 'HEAD'])).toBe(kept)
    }),
  )
})

test('bounds a next task whose ref cannot be written', async () => {
  await run(
    Effect.gen(function* () {
      const { id, root, committed, delegate, record, checkouts } = yield* fixture

      yield* committed

      const { task } = yield* delegate(id, 'worker')
      const again = { ...task, toolCallId: ToolCallId.make('again') }
      const delegated = yield* record(again, {})

      yield* write(root, { [`.git/${taskRefs(again).base}.lock`]: '' })

      expect(yield* starts(checkouts, delegated, id)).toEqual(bounded)
      expect(yield* checkouts.startFailure(again)).toContain('.lock')
    }),
  )
})

test('refuses a worker whose thread was saved outside its worktree', async () => {
  await run(
    Effect.gen(function* () {
      const { database, id, committed, record, checkouts } = yield* fixture

      yield* committed

      const task = isolatedTaskOf(id, 'worker')

      const delegated = yield* record(task, { base: yield* checkouts.snapshot(task) })

      yield* Effect.flatMap(ThreadCatalog, (catalog) =>
        catalog.prepareWorker(task.worker, id),
      ).pipe(Effect.provide(threadCatalogLayer(database)))

      expect(yield* checkouts.begin(id, delegated, delegated)).toBe(false)
      expect(yield* checkouts.startFailure(task)).toContain('outside its worktree')
    }),
  )
})

const refuseReady = (database: string, sql: string) =>
  Effect.sync(() => {
    const db = new Database(database)

    db.run(sql)

    db.close()
  })

const unready = Effect.gen(function* () {
  const project = yield* fixture
  const { database, fs, home, id, committed, record, checkouts } = project

  yield* committed

  const task = isolatedTaskOf(id, 'worker')

  const delegated = yield* record(task, { base: yield* checkouts.snapshot(task) })
  const worktree = join(home, '.harness/task-worktrees/project/worker')

  yield* refuseReady(
    database,
    `CREATE TRIGGER refuse_ready BEFORE UPDATE OF ready ON task_worktrees
      BEGIN SELECT RAISE(ABORT, 'no'); END`,
  )

  yield* Effect.flip(checkouts.begin(id, delegated, delegated))

  expect(yield* fs.exists(join(worktree, '.git'))).toBe(true)

  yield* refuseReady(database, 'DROP TRIGGER refuse_ready')

  return { ...project, delegated, worktree }
})

test('starts again from a worktree that was added but never marked ready', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, root, id, checkouts, delegated, worktree } = yield* unready

      expect(yield* checkouts.begin(id, delegated, delegated)).toBe(true)
      expect(yield* fs.exists(join(worktree, 'a.txt'))).toBe(true)
      expect(yield* registered(root)).toHaveLength(2)
    }),
  )
})

test.each([
  [
    'the claim of an unfinished add',
    'harness task worktree of worker',
    initial['a.txt'],
    ': none.',
  ],
  ['a lock of the user', 'on a removable drive', null, ' (1):\nD a.txt'],
])(
  'treats a ready worktree with %s by what the lock says',
  async (_name, reason, file, changed) => {
    await run(
      Effect.gen(function* () {
        const { fs, root, id, committed, delegate, next, told, report } = yield* fixture

        yield* committed

        const { task, worktree } = yield* delegate(id, 'worker')

        yield* told(task)

        yield* git(root, ['worktree', 'lock', '--reason', reason, worktree])

        yield* fs.remove(join(worktree, 'a.txt'))

        const second = yield* next(task, 'second')

        expect(yield* read(worktree, 'a.txt')).toBe(file)
        expect(yield* report(second)).toContain(`Changed files${changed}`)
      }),
    )
  },
)

test('saves no result from a ready worktree that still carries the lock of its add', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, root, id, committed, delegate, report } = yield* fixture

      yield* committed

      const { task, worktree } = yield* delegate(id, 'worker')

      yield* git(root, [
        'worktree',
        'lock',
        '--reason',
        'harness task worktree of worker',
        worktree,
      ])

      yield* fs.remove(join(worktree, 'a.txt'))

      expect(yield* report(task)).toStartWith('Could not save the result of worker worker: ')
      expect(yield* git(root, ['for-each-ref', 'refs/harness/tasks/worker/*/result'])).toBe('')
    }),
  )
})

test('records no deletion from a recreation that stopped before its end', async () => {
  await run(
    Effect.gen(function* () {
      const { database, fs, root, id, committed, delegate, record, next, told, report, checkouts } =
        yield* fixture

      yield* committed

      const { task, worktree } = yield* delegate(id, 'worker')

      yield* told(task)

      yield* finishRun(database, task)

      yield* fs.remove(worktree, { recursive: true })

      yield* write(root, {
        '.git/hooks/post-checkout':
          '#!/bin/sh\nrm a.txt\nmkdir "$(git rev-parse --git-dir)/harness-worker"\n',
      })

      yield* fs.chmod(join(root, '.git/hooks/post-checkout'), 0o755)

      const second = { ...task, toolCallId: ToolCallId.make('second') }
      const delegated = yield* record(second, {})

      yield* Effect.flip(checkouts.begin(id, delegated, delegated))

      yield* fs.remove(join(root, '.git/hooks/post-checkout'))

      yield* finishRun(database, second)

      yield* checkouts.release(id)

      expect(yield* fs.exists(worktree)).toBe(false)

      const third = yield* next(second, 'third')

      expect(yield* read(worktree, 'a.txt')).toBe(initial['a.txt'])
      expect(yield* report(third)).toContain('Changed files: none.')
    }),
  )
})

const deleteThread = (database: string, id: ThreadId) =>
  Effect.sync(() => {
    const db = new Database(database)

    db.run('DELETE FROM thread_events WHERE thread_id = ?', [id])

    db.run('DELETE FROM threads WHERE id = ?', [id])

    db.close()
  })

test('saves the files of a deleted thread before it removes a worktree, and keeps one it cannot save', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, database, root, id, committed, delegate, report, checkouts } = yield* fixture

      yield* committed

      yield* git(root, ['config', 'status.showUntrackedFiles', 'no'])

      const plain = yield* delegate(id, 'plain')
      const nested = yield* delegate(id, 'nested')

      yield* write(plain.worktree, { 'untracked.txt': 'untracked\n' })

      yield* write(nested.worktree, { 'inner/file.txt': 'inner\n' })

      yield* git(join(nested.worktree, 'inner'), ['init', '--quiet'])

      yield* git(join(nested.worktree, 'inner'), ['add', '-A'])

      yield* git(join(nested.worktree, 'inner'), [...commit, '--quiet', '-m', 'inner'])

      expect(yield* report(nested.task)).toBe(
        `Could not save the result of worker nested: isolate does not support submodules or nested repositories: inner. Its files are in ${nested.worktree}.`,
      )

      yield* deleteThread(database, id)

      yield* checkouts.recover

      expect(yield* fs.exists(plain.worktree)).toBe(false)

      const [saved = ''] = (yield* git(root, [
        'for-each-ref',
        '--format=%(refname)',
        'refs/harness/tasks/plain',
      ]))
        .split('\n')
        .filter((ref) => ref.includes('/removed/'))

      expect(yield* git(root, ['show', `${saved}:untracked.txt`])).toBe('untracked')
      expect(yield* read(nested.worktree, 'inner/file.txt')).toBe('inner\n')
    }),
  )
})

test('keeps a worktree that gains a file after its save, whatever Git hides from status', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, database, root, id, committed, delegate, checkouts } = yield* fixture

      yield* committed

      yield* git(root, ['config', 'status.showUntrackedFiles', 'no'])

      const { worktree } = yield* delegate(id, 'worker')

      yield* write(worktree, { 'untracked.txt': 'untracked\n' })

      yield* write(root, {
        '.git/hooks/post-index-change': '#!/bin/sh\n[ -e late.txt ] || echo late > late.txt\n',
      })

      yield* fs.chmod(join(root, '.git/hooks/post-index-change'), 0o755)

      yield* deleteThread(database, id)

      yield* checkouts.recover

      expect(yield* read(worktree, 'late.txt')).toBe('late\n')
    }),
  )
})

test('starts again from a worktree that an interrupted add left locked', async () => {
  await run(
    Effect.gen(function* () {
      const { root, id, checkouts, delegated, worktree } = yield* unready

      yield* git(root, ['worktree', 'remove', worktree])

      yield* git(root, [
        'worktree',
        'add',
        '--quiet',
        '--lock',
        '--reason',
        'harness task worktree of worker',
        '--detach',
        worktree,
        'HEAD',
      ])

      expect(yield* checkouts.begin(id, delegated, delegated)).toBe(true)
      expect(yield* registered(root)).toHaveLength(2)
    }),
  )
})

test('keeps the record of a worktree that it cannot remove after its thread is deleted', async () => {
  await run(
    Effect.gen(function* () {
      const { database, fs, root, id, checkouts, worktree } = yield* unready

      yield* git(root, ['worktree', 'lock', worktree])

      yield* deleteThread(database, id)

      yield* checkouts.recover

      expect(yield* fs.exists(worktree)).toBe(true)

      yield* git(root, ['worktree', 'unlock', worktree])

      yield* checkouts.recover

      expect(yield* fs.exists(worktree)).toBe(false)
    }),
  )
})

test('counts only failures in a row against one call', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, id, committed, record, delegate, checkouts } = yield* fixture

      yield* committed

      const { task, worktree } = yield* delegate(id, 'worker')
      const delegated = yield* record(task, {})

      const start = checkouts
        .begin(id, delegated, delegated)
        .pipe(Effect.match({ onFailure: () => 'retry', onSuccess: String }))

      const away = fs
        .rename(worktree, `${worktree}-aside`)
        .pipe(Effect.andThen(write(worktree, { 'file.txt': 'in the way\n' })))

      const back = fs
        .remove(worktree, { recursive: true })
        .pipe(Effect.andThen(fs.rename(`${worktree}-aside`, worktree)))

      yield* away

      const first = [yield* start, yield* start]

      yield* back

      const between = yield* start

      yield* away

      expect([...first, between, yield* start, yield* start]).toEqual([
        'retry',
        'retry',
        'true',
        'retry',
        'retry',
      ])
    }),
  )
})

test('removes, after its thread is deleted, a worktree that was added but never marked ready', async () => {
  await run(
    Effect.gen(function* () {
      const { database, fs, root, id, checkouts, worktree } = yield* unready

      yield* deleteThread(database, id)

      yield* checkouts.recover

      expect(yield* fs.exists(worktree)).toBe(false)
      expect(yield* registered(root)).toHaveLength(1)
    }),
  )
})

test.each(['--cone', '--no-cone'])(
  'keeps the files outside a sparse checkout made with %s in snapshots and results',
  async (mode) => {
    await run(
      Effect.gen(function* () {
        const { root, id, committed, delegate, report } = yield* fixture

        yield* committed

        const pattern = mode === '--cone' ? 'sub' : '/sub/'

        yield* git(root, ['sparse-checkout', 'set', mode, pattern])

        yield* write(root, { 'outside/coordinator.txt': 'coordinator\n' })

        const { task, base, worktree } = yield* delegate(id, 'worker')

        expect((yield* git(root, ['ls-tree', '-r', '--name-only', base])).split('\n')).toEqual(
          [...Object.keys(initial), 'outside/coordinator.txt'].sort(),
        )

        yield* write(worktree, { 'elsewhere/worker.txt': 'worker\n' })

        expect(yield* report(task)).toContain('Changed files (1):\nA elsewhere/worker.txt')
      }),
    )
  },
)

test('snapshots a change that only the timestamp of the index reveals', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, root, id, committed, delegate } = yield* fixture
      const at = new Date(1_700_000_000_000)
      const file = join(root, 'a.txt')

      yield* git(root, ['config', 'core.trustctime', 'false'])

      yield* fs.utimes(file, at, at)

      yield* committed

      yield* fs.writeFileString(file, 'one\ntwo\nthreE\n')

      yield* fs.utimes(file, at, at)

      yield* fs.utimes(join(root, '.git/index'), at, at)

      const { base } = yield* delegate(id, 'worker')

      expect(yield* git(root, ['show', `${base}:a.txt`])).toBe('one\ntwo\nthreE')
    }),
  )
})

test('gives up after three attempts to create a worktree and records why', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, directory, root, id, committed, record, checkouts } = yield* fixture
      const attempts = join(directory, 'attempts')

      yield* write(root, { '.gitattributes': 'a.txt filter=broken\n' })

      yield* committed

      yield* git(root, ['config', 'filter.broken.clean', 'cat'])

      yield* git(root, ['config', 'filter.broken.smudge', `echo x >> '${attempts}'; exit 1`])

      yield* git(root, ['config', 'filter.broken.required', 'true'])

      const task = isolatedTaskOf(id, 'worker')

      const delegated = yield* record(task, { base: yield* checkouts.snapshot(task) })

      expect(yield* starts(checkouts, delegated, id)).toEqual(bounded)

      expect(yield* fs.readFileString(attempts)).toBe('x\nx\nx\n')

      const failure = yield* checkouts.startFailure(task)

      expect(failure).toStartWith(
        'Worker worker could not start. Harness could not prepare its worktree in 3 attempts: ',
      )

      expect(failure).toContain('smudge filter broken failed')

      expect(
        yield* checkouts.startFailure({ ...task, toolCallId: ToolCallId.make('other') }),
      ).toBeUndefined()
    }),
  )
})

const refused = Effect.fnUntraced(function* (
  prepare: (root: string) => Effect.Effect<unknown, unknown, FileSystem.FileSystem>,
) {
  const { root, id, committed, checkouts } = yield* fixture

  yield* committed

  yield* prepare(root)

  const failure = yield* Effect.flip(checkouts.snapshot(isolatedTaskOf(id, 'worker')))

  return failure.message
})

test.each([
  [
    'a directory without Git',
    (root: string) =>
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.remove(join(root, '.git'), { recursive: true }),
      ),
    'isolate needs a Git repository with a working tree.',
  ],
  [
    'a bare repository',
    (root: string) => git(root, ['config', 'core.bare', 'true']),
    'isolate needs a Git repository with a working tree.',
  ],
  [
    'unmerged files',
    (root: string) =>
      Effect.gen(function* () {
        const blob = yield* git(root, ['rev-parse', 'HEAD:a.txt'])

        yield* git(
          root,
          ['update-index', '--index-info'],
          `0 ${'0'.repeat(40)}\ta.txt\n100644 ${blob} 1\ta.txt\n100644 ${blob} 2\ta.txt\n`,
        )
      }),
    'The checkout has unmerged files. Resolve them before you delegate with isolate.',
  ],
  [
    'a submodule',
    (root: string) =>
      Effect.gen(function* () {
        const head = yield* git(root, ['rev-parse', 'HEAD'])

        yield* git(root, ['update-index', '--add', '--cacheinfo', `160000,${head},vendor`])

        yield* write(root, { 'vendor/.keep': '' })

        yield* git(join(root, 'vendor'), ['init', '--quiet'])

        yield* git(join(root, 'vendor'), [...commit, '--quiet', '--allow-empty', '-m', 'nested'])
      }),
    'isolate does not support submodules or nested repositories: vendor.',
  ],
  [
    'too much untracked content',
    (root: string) =>
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs
          .writeFileString(join(root, 'huge'), '')
          .pipe(Effect.andThen(fs.truncate(join(root, 'huge'), 129 * 1024 * 1024))),
      ),
    'The checkout has more than 4096 untracked files or 128 MiB of them. Ignore or remove some, or delegate without isolate.',
  ],
  [
    'too many untracked files',
    (root: string) =>
      Effect.promise(() =>
        Promise.all(
          Array.from({ length: 4097 }, (_, index) => Bun.write(join(root, `n${index}`), '')),
        ),
      ),
    'The checkout has more than 4096 untracked files or 128 MiB of them. Ignore or remove some, or delegate without isolate.',
  ],
])('refuses to snapshot %s', async (_name, prepare, message) => {
  expect(await run(refused(prepare))).toBe(message)
})
