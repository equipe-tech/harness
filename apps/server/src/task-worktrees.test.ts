import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import type { IsolatedTask } from '@harness/agent-loop/task-checkouts'
import type { DelegatedTask } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem } from 'effect'

import { git } from './git-checkout.ts'
import { run, runShell, threadProject } from './scenario.test-utils.ts'
import { makeTaskWorktrees } from './task-worktrees.ts'

const commit = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit']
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

  const threadAt = (cwd: string) =>
    Effect.flatMap(ThreadCatalog, (catalog) =>
      catalog.create({
        cwd,
        systemPrompt: '',
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
      }),
    ).pipe(Effect.provide(threadCatalogLayer(project.database)))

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
      const task: IsolatedTask = {
        coordinator,
        worker: ThreadId.make(name),
        runId: RunId.make('run'),
        toolCallId: ToolCallId.make(`task-${name}`),
      }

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

      expect(report).not.toContain('nothing changed')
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

      const { runId, toolCallId } = task

      yield* Effect.flatMap(ThreadStore, (store) =>
        store.appendBatch(id, [
          { _tag: 'TaskFinished', runId, toolCallId },
          { _tag: 'RunCancelled', runId },
        ]),
      ).pipe(Effect.provide(ThreadStore.sqlite(database)))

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

      const task: IsolatedTask = {
        coordinator: id,
        worker: ThreadId.make('worker'),
        runId: RunId.make('run'),
        toolCallId: ToolCallId.make('task'),
      }

      const delegated = yield* record(task, { base: yield* checkouts.snapshot(task) })

      const begin = checkouts
        .begin(id, delegated, delegated)
        .pipe(Effect.match({ onFailure: () => 'retry', onSuccess: String }))

      expect([yield* begin, yield* begin, yield* begin, yield* begin]).toEqual([
        'retry',
        'retry',
        'false',
        'false',
      ])

      expect(yield* fs.readFileString(attempts)).toBe('x\nx\nx\n')

      const failure = yield* checkouts.startFailure(task)

      expect(failure).toStartWith(
        'Worker worker could not start. Git could not create its worktree in 3 attempts: ',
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
  born = true,
) {
  const { root, id, committed, checkouts } = yield* fixture

  if (born) {
    yield* committed
  }

  yield* prepare(root)

  const failure = yield* Effect.flip(
    checkouts.snapshot({
      coordinator: id,
      worker: ThreadId.make('worker'),
      runId: RunId.make('run'),
      toolCallId: ToolCallId.make('task'),
    }),
  )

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
