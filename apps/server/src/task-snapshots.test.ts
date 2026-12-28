import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { snapshotWaits } from '@harness/agent-loop/task-checkouts'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'

import { git } from './git-checkout.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { taskRefs } from './task-snapshot.ts'
import { makeTaskWorktrees } from './task-worktrees.ts'
import { commit } from './worktree-placement.fixture.ts'

const delegation = (name: string) => ({
  _tag: 'TaskDelegated' as const,
  worker: ThreadId.make(name),
  runId: RunId.make('run'),
  toolCallId: ToolCallId.make(name),
  task: 'Edit the file.',
})

const checkout = Effect.gen(function* () {
  const { fs, cwd, directory, id, database } = yield* threadProject
  const root = yield* fs.realPath(cwd)
  const catalog = threadCatalogLayer(database)
  const checkouts = yield* makeTaskWorktrees(database, catalog, directory, () => Effect.void)
  const file = join(root, 'file')

  yield* git(root, ['init', '--quiet', '--initial-branch=main'])

  yield* fs.writeFileString(file, 'original\n')

  yield* git(root, ['add', 'file'])

  yield* git(root, [...commit, '-qm', 'initial'])

  const afterFirst = Effect.fnUntraced(function* (command: string) {
    const hook = join(root, '.git/hooks/reference-transaction')

    yield* fs.writeFileString(
      hook,
      `#!/bin/sh\nif [ "$1" = committed ] && grep -q 'refs/harness/tasks/first/.*/base$'; then\n${command}\nfi\n`,
    )

    yield* fs.chmod(hook, 0o755)
  })

  const response = (...names: ReadonlyArray<string>) => {
    const waits = names.map(delegation)

    return snapshotWaits(checkouts, id, waits, new Set(waits.map(({ toolCallId }) => toolCallId)))
  }

  const rows = Effect.flatMap(ThreadCatalog, (threads) => threads.taskWorktrees.list).pipe(
    Effect.provide(catalog),
  )

  return { fs, root, id, file, database, checkouts, afterFirst, response, rows }
})

const bases = (events: Effect.Success<ReturnType<typeof snapshotWaits>>) =>
  events.flatMap((event) =>
    event._tag === 'TaskDelegated' && event.isolation?.base ? [event.isolation.base] : [],
  )

test('isolated siblings keep one checkout image while later responses see new edits', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, root, file, afterFirst, response, rows } = yield* checkout
      const original = yield* git(root, ['rev-parse', 'HEAD'])

      yield* git(root, [...commit, '--allow-empty', '-qm', 'advance'])

      const advanced = yield* git(root, ['rev-parse', 'HEAD'])

      yield* git(root, ['update-ref', 'HEAD', original])

      yield* fs.writeFileString(file, 'before\n')

      yield* afterFirst(
        `echo after > '${file}'\ngit -c core.hooksPath=/dev/null update-ref HEAD ${advanced}`,
      )

      const first = yield* response('first', 'second')

      expect(yield* fs.readFileString(file)).toBe('after\n')
      expect(yield* git(root, ['rev-parse', 'HEAD'])).toBe(advanced)

      expect(
        yield* Effect.forEach(bases(first), (base) =>
          git(root, ['show', '-s', '--format=%P', base]),
        ),
      ).toEqual([original, original])

      const next = yield* response('first', 'third')

      expect(next[0]).toEqual(first[0])

      const saved = yield* rows

      expect(
        yield* Effect.forEach(saved, ({ head }) => git(root, ['show', `${head}:file`])),
      ).toEqual(['before', 'before', 'after'])

      expect(yield* git(root, ['for-each-ref', '--format=%(subject)', 'refs/harness/tasks'])).toBe(
        'harness: base of worker first\nharness: base of worker second\nharness: base of worker third',
      )
    }),
  )
})

test('keeps the captured tree when the first worker cannot save its catalog entry', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, root, file, database, afterFirst, response, rows } = yield* checkout

      using db = new Database(database)

      db.run(`CREATE TRIGGER refuse_first BEFORE INSERT ON task_worktrees
        WHEN NEW.worker = 'first' BEGIN SELECT RAISE(ABORT, 'refused'); END`)

      yield* fs.writeFileString(file, 'before\n')

      yield* afterFirst(`echo after > '${file}'`)

      const events = yield* response('first', 'second')

      expect(events).toMatchObject([
        { _tag: 'ToolCallFinished', toolCallId: 'first', outcome: { _tag: 'Failed' } },
        { _tag: 'TaskDelegated', worker: 'second' },
      ])

      const second = yield* Effect.fromNullishOr(bases(events)[0])

      const published = yield* git(root, [
        'for-each-ref',
        '--format=%(objectname)',
        'refs/harness/tasks/first',
      ])

      expect((yield* rows).map(({ worker }) => worker)).toEqual([ThreadId.make('second')])
      expect(yield* fs.readFileString(file)).toBe('after\n')
      expect(yield* git(root, ['show', `${second}:file`])).toBe('before')

      db.run('DROP TRIGGER refuse_first')

      const retried = yield* response('first')

      expect(bases(retried)).toEqual([published])
      expect(yield* git(root, ['show', `${published}:file`])).toBe('before')
    }),
  )
})

test('a failed capture does not bind later calls to the checkout that failed', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, root, id, checkouts, rows } = yield* checkout
      const snapshot = checkouts.snapshotForResponse(id)
      const blob = yield* git(root, ['rev-parse', 'HEAD:file'])

      yield* git(
        root,
        ['update-index', '--index-info'],
        `0 ${'0'.repeat(40)}\tfile\n100644 ${blob} 1\tfile\n100644 ${blob} 2\tfile\n`,
      )

      expect((yield* Effect.flip(snapshot(delegation('first')))).message).toContain(
        'unmerged files',
      )

      yield* fs.rename(root, `${root}-old`)

      yield* git(`${root}-old`, ['clone', '--quiet', '--no-local', `${root}-old`, root])

      const base = yield* snapshot(delegation('second'))

      expect(yield* git(root, ['show', `${base}:file`])).toBe('original')
      expect((yield* rows).map(({ worker }) => worker)).toEqual([ThreadId.make('second')])
    }),
  )
})

test('does not publish a sibling base into a replacement repository at the same path', async () => {
  await run(
    Effect.gen(function* () {
      const { root, afterFirst, response, rows } = yield* checkout

      yield* git(root, ['clone', '--quiet', '--no-local', root, `${root}-replacement`])

      yield* afterFirst(`mv '${root}' '${root}-old' && mv '${root}-replacement' '${root}'`)

      expect(yield* response('first', 'second')).toMatchObject([
        { _tag: 'TaskDelegated', worker: 'first' },
        { _tag: 'ToolCallFinished', toolCallId: 'second', outcome: { _tag: 'Failed' } },
      ])

      expect(yield* git(root, ['for-each-ref', 'refs/harness/tasks'])).toBe('')
      expect((yield* rows).map(({ worker }) => worker)).toEqual([ThreadId.make('first')])
    }),
  )
})

test('retries a failed capture and keeps a ref failure local to its call', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, root, id, file, afterFirst, response, rows } = yield* checkout
      const marker = join(root, '.git/failed')
      const ref = taskRefs({ coordinator: id, ...delegation('locked') }).base

      yield* fs.writeFileString(join(root, '.gitattributes'), 'file filter=once\n')

      yield* git(root, ['config', 'filter.once.required', 'true'])

      yield* git(root, [
        'config',
        'filter.once.clean',
        `if [ -f '${marker}' ]; then cat; else touch '${marker}'; exit 1; fi`,
      ])

      yield* fs.writeFileString(file, 'edited\n')

      yield* afterFirst(`echo later > '${file}'`)

      yield* fs.makeDirectory(join(root, '.git', ref, '..'), { recursive: true })

      yield* fs.writeFileString(join(root, '.git', `${ref}.lock`), '')

      expect(yield* response('broken', 'first', 'locked', 'last')).toMatchObject([
        { _tag: 'ToolCallFinished', toolCallId: 'broken', outcome: { _tag: 'Failed' } },
        { _tag: 'TaskDelegated', worker: 'first' },
        { _tag: 'ToolCallFinished', toolCallId: 'locked', outcome: { _tag: 'Failed' } },
        { _tag: 'TaskDelegated', worker: 'last' },
      ])

      const saved = yield* rows

      expect(saved.map(({ worker }) => worker)).toEqual([
        ThreadId.make('first'),
        ThreadId.make('last'),
      ])

      expect(
        yield* Effect.forEach(saved, ({ head }) => git(root, ['show', `${head}:file`])),
      ).toEqual(['edited', 'edited'])
    }),
  )
})
