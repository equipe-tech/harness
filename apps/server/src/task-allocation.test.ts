import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { git } from './git-checkout.ts'
import { run, runShell, threadProject } from './scenario.test-utils.ts'
import { createAllocation, inspectAllocation } from './task-allocation.ts'
import { commit } from './worktree-placement.fixture.ts'

const repository = Effect.gen(function* () {
  const { directory, fs } = yield* threadProject
  const base = yield* fs.realPath(directory)
  const root = join(base, "team's project")
  const admin = join(root, '.git')
  const hooks = join(admin, 'hooks')
  const log = join(base, 'hooks.log')
  const other = join(admin, 'worktrees/other')

  yield* fs.makeDirectory(root)

  yield* git(root, ['init', '--quiet', '--initial-branch=main'])

  yield* git(root, ['config', 'core.hooksPath', hooks])

  yield* git(root, [...commit, '--quiet', '--allow-empty', '-m', 'initial'])

  const head = yield* git(root, ['rev-parse', 'HEAD'])

  const hook = Effect.fnUntraced(function* (script: string) {
    const path = join(hooks, 'post-checkout')

    yield* fs.makeDirectory(hooks, { recursive: true })

    yield* fs.writeFileString(path, `#!/bin/sh\necho "$@" >> "${log}"\n${script}\n`)

    yield* fs.chmod(path, 0o755)
  })

  yield* hook('')

  const changeRegistration = Effect.fnUntraced(function* (firstRead: string, meanwhile = ':') {
    const commondir = join(other, 'commondir')
    const complete = join(base, 'commondir')

    yield* fs.makeDirectory(other, { recursive: true })

    yield* fs.writeFileString(join(other, 'locked'), 'initializing\n')

    yield* fs.writeFileString(join(other, 'gitdir'), `${base}/other/.git\n`)

    yield* fs.writeFileString(join(other, 'HEAD'), `${head}\n`)

    yield* fs.writeFileString(complete, '../..\n')

    yield* runShell(`mkfifo "${commondir}"`, root)

    expect((yield* fs.stat(commondir)).type).toBe('FIFO')

    yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.spawn([
          'sh',
          '-c',
          `exec 3> "${commondir}"; ${meanwhile}; mv "${complete}" "${commondir}"; printf '${firstRead}' >&3`,
        ]),
      ),
      (writer) =>
        Effect.promise(() => {
          writer.kill('SIGKILL')

          return writer.exited
        }),
    )
  })

  return {
    fs,
    base,
    root,
    head,
    hook,
    changeRegistration,
    allocation: {
      worker: ThreadId.make('worker'),
      repository: admin,
      path: join(base, 'worktrees/worker'),
    },
    hookRuns: fs.readFileString(log).pipe(Effect.orElseSucceed(() => '')),
    ranOnce: `${'0'.repeat(40)} ${head} 1\n`,
  }
})

const traced = (trace: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const target = process.env['GIT_TRACE2_EVENT']

      process.env['GIT_TRACE2_EVENT'] = trace

      return target
    }),
    (target) =>
      Effect.sync(() => {
        if (target === undefined) {
          delete process.env['GIT_TRACE2_EVENT']
        } else {
          process.env['GIT_TRACE2_EVENT'] = target
        }
      }),
  )

test.each([
  ['writes', ''],
  ['removes', '../gone/../..'],
])(
  'adds a worktree and runs its hook once while Git %s another registration',
  (_change, firstRead) =>
    run(
      Effect.gen(function* () {
        const { head, allocation, changeRegistration, hookRuns, ranOnce } = yield* repository

        yield* changeRegistration(firstRead)

        yield* createAllocation(allocation, head)

        expect(yield* inspectAllocation(allocation)).toBe('Owned')
        expect(yield* hookRuns).toBe(ranOnce)
      }),
    ),
)

test.each(['false', 'true'])(
  'adds a worktree once when its hook fails, with relative worktree paths set to %s',
  (relative) =>
    run(
      Effect.gen(function* () {
        const { fs, base, root, head, hook, allocation, hookRuns, ranOnce } = yield* repository
        const trace = join(base, 'trace.json')

        yield* git(root, ['config', 'worktree.useRelativePaths', relative])

        yield* hook(`echo 'fatal: failed to read worktrees/other/commondir' >&2\nexit 1`)

        yield* traced(trace)

        yield* createAllocation(allocation, head)

        const starts = (yield* fs.readFileString(trace))
          .split('\n')
          .filter((line) => line.includes('"event":"start"') && line.includes('"worktree","add"'))

        expect(yield* inspectAllocation(allocation)).toBe('Owned')
        expect(yield* hookRuns).toBe(ranOnce)
        expect(starts).toHaveLength(1)
      }),
    ),
)

test('leaves alone a directory that appears at its path before the add is repeated', () =>
  run(
    Effect.gen(function* () {
      const { fs, base, head, allocation, changeRegistration, hookRuns } = yield* repository
      const directory = join(base, 'elsewhere')

      yield* fs.makeDirectory(directory)

      yield* fs.makeDirectory(join(base, 'worktrees'))

      yield* changeRegistration('', `ln -s "${directory}" "${allocation.path}"`)

      expect(yield* Effect.flip(createAllocation(allocation, head))).toMatchObject({
        _tag: 'GitFailure',
      })

      expect(yield* fs.readDirectory(directory)).toEqual([])
      expect(yield* fs.readLink(allocation.path)).toBe(directory)
      expect(yield* hookRuns).toBe('')
    }),
  ))

test('claims no worktree that another program put at its path', () =>
  run(
    Effect.gen(function* () {
      const { fs, head, allocation } = yield* repository
      const { repository: admin, path } = allocation

      yield* git(admin, ['worktree', 'add', '--detach', path, head])

      yield* git(admin, ['worktree', 'lock', '--reason', 'in use', path])

      expect(yield* Effect.flip(createAllocation(allocation, head))).toMatchObject({
        _tag: 'GitFailure',
        output: expect.stringContaining('already exists'),
      })

      expect(yield* fs.exists(join(admin, 'worktrees/worker/harness-worker'))).toBe(false)
      expect(yield* fs.readFileString(join(admin, 'worktrees/worker/locked'))).toBe('in use\n')
      expect(yield* inspectAllocation(allocation)).toBe('Foreign')
    }),
  ))
