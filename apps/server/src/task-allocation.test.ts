import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

import { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { git } from './git-checkout.ts'
import { run, runShell, threadProject } from './scenario.test-utils.ts'
import { createAllocation, discardAllocation, inspectAllocation } from './task-allocation.ts'
import { commit } from './worktree-placement.fixture.ts'

const traces = mkdtempSync(join(resolve(tmpdir()), 'harness-git-trace-'))
const trace = join(traces, 'events.json')
const target = process.env['GIT_TRACE2_EVENT']

beforeAll(() => {
  process.env['GIT_TRACE2_EVENT'] = trace
})

afterAll(() => {
  if (target === undefined) {
    delete process.env['GIT_TRACE2_EVENT']
  } else {
    process.env['GIT_TRACE2_EVENT'] = target
  }

  rmSync(traces, { recursive: true })
})

const starts = (command: string, path: string) =>
  readFileSync(trace, 'utf8')
    .split('\n')
    .filter(
      (line) =>
        line.includes('"event":"start"') &&
        line.includes(`"worktree","${command}"`) &&
        line.includes(JSON.stringify(path)),
    )

const quoted = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`

const repository = Effect.gen(function* () {
  const { directory, fs } = yield* threadProject
  const base = yield* fs.realPath(directory)
  const root = join(base, "team's\nproject")
  const admin = join(root, '.git')
  const hooks = join(admin, 'hooks')
  const log = join(base, 'hooks.log')
  const other = join(admin, 'worktrees/other')

  yield* fs.makeDirectory(root)

  yield* git(root, ['init', '--quiet', '--initial-branch=main', '--object-format=sha1'])

  yield* git(root, ['config', 'core.hooksPath', hooks])

  yield* git(root, [...commit, '--quiet', '--allow-empty', '-m', 'initial'])

  const head = yield* git(root, ['rev-parse', 'HEAD'])

  const hook = Effect.fnUntraced(function* (script: string) {
    const path = join(hooks, 'post-checkout')

    yield* fs.makeDirectory(hooks, { recursive: true })

    yield* fs.writeFileString(path, `#!/bin/sh\necho "$@" >> ${quoted(log)}\n${script}\n`)

    yield* fs.chmod(path, 0o755)
  })

  yield* hook('')

  const register = Effect.gen(function* () {
    yield* fs.makeDirectory(other, { recursive: true })

    yield* fs.writeFileString(join(other, 'locked'), 'initializing\n')

    yield* fs.writeFileString(join(other, 'gitdir'), `${base}/other/.git\n`)

    yield* fs.writeFileString(join(other, 'HEAD'), `${head}\n`)
  })

  const changeRegistration = Effect.fnUntraced(function* (firstRead: string, meanwhile = ':') {
    const commondir = join(other, 'commondir')
    const complete = join(base, 'commondir')

    yield* register

    yield* fs.writeFileString(complete, '../..\n')

    yield* runShell(`mkfifo ${quoted(commondir)}`, root)

    expect((yield* fs.stat(commondir)).type).toBe('FIFO')

    yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.spawn([
          'sh',
          '-c',
          `exec 3> ${quoted(commondir)}; ${meanwhile}; mv ${quoted(complete)} ${quoted(commondir)}; printf '${firstRead}' >&3`,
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
    leaveRegistrationUnreadable: Effect.andThen(
      register,
      fs.writeFileString(join(other, 'commondir'), ''),
    ),
    other,
    allocation: {
      worker: ThreadId.make('worker'),
      repository: admin,
      path: join(base, 'worktrees/worker'),
    },
    hookRuns: fs.readFileString(log).pipe(Effect.orElseSucceed(() => '')),
    ranOnce: `${'0'.repeat(40)} ${head} 1\n`,
  }
})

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

const [version = ''] = /\d+\.\d+/u.exec(Bun.spawnSync(['git', '--version']).stdout.toString()) ?? []

const relativePaths = Bun.semver.satisfies(`${version}.0`, '>=2.48.0')
  ? ['false', 'true']
  : ['false']

test.each(relativePaths)(
  'adds a worktree once when its hook fails, with relative worktree paths set to %s',
  (relative) =>
    run(
      Effect.gen(function* () {
        const { fs, root, head, hook, allocation, hookRuns, ranOnce } = yield* repository

        yield* git(root, ['config', 'worktree.useRelativePaths', relative])

        yield* hook(`echo 'fatal: failed to read worktrees/other/commondir' >&2\nexit 1`)

        yield* createAllocation(allocation, head)

        const linked = yield* fs.readFileString(
          join(allocation.repository, 'worktrees/worker/gitdir'),
        )

        expect(isAbsolute(linked)).toBe(relative === 'false')
        expect(yield* inspectAllocation(allocation)).toBe('Owned')
        expect(yield* hookRuns).toBe(ranOnce)
        expect(starts('add', allocation.path)).toHaveLength(1)
      }),
    ),
)

test('gives up after five adds while another registration stays unreadable', () =>
  run(
    Effect.gen(function* () {
      const { head, allocation, leaveRegistrationUnreadable, hookRuns } = yield* repository

      yield* leaveRegistrationUnreadable

      expect(yield* Effect.flip(createAllocation(allocation, head))).toMatchObject({
        _tag: 'GitFailure',
        args: expect.arrayContaining(['worktree', 'add']),
      })

      expect(starts('add', allocation.path)).toHaveLength(5)
      expect(yield* inspectAllocation(allocation)).toBe('Absent')
      expect(yield* hookRuns).toBe('')
    }),
  ))

test('reports the failed add when a file appears at its path', () =>
  run(
    Effect.gen(function* () {
      const { fs, base, head, allocation, changeRegistration } = yield* repository
      const { path } = allocation

      yield* fs.makeDirectory(join(base, 'worktrees'))

      yield* changeRegistration('', `echo notes > ${quoted(path)}`)

      expect(yield* Effect.flip(createAllocation(allocation, head))).toMatchObject({
        _tag: 'GitFailure',
        output: expect.stringContaining('worktrees/other/commondir'),
      })

      expect(yield* Effect.flip(inspectAllocation(allocation))).toMatchObject({
        _tag: 'PlatformError',
      })

      expect(starts('add', allocation.path)).toHaveLength(1)
      expect(yield* fs.readFileString(path)).toBe('notes\n')
    }),
  ))

test('tries an add of an unknown commit once', () =>
  run(
    Effect.gen(function* () {
      const { allocation } = yield* repository
      const unknown = 'refs/heads/unknown'

      expect(yield* Effect.flip(createAllocation(allocation, unknown))).toMatchObject({
        _tag: 'GitFailure',
        args: expect.arrayContaining(['worktree', 'add', unknown]),
      })

      expect(starts('add', allocation.path)).toHaveLength(1)
      expect(yield* inspectAllocation(allocation)).toBe('Absent')
    }),
  ))

test('runs a checkout filter once when it fails on a worktree of another repository', () =>
  run(
    Effect.gen(function* () {
      const { fs, base, root, allocation } = yield* repository
      const failure = `fatal: Invalid path '${base}/another/.git/worktrees/gone'`

      yield* fs.writeFileString(join(root, 'notes.txt'), 'notes\n')

      yield* git(root, ['add', 'notes.txt'])

      yield* git(root, [...commit, '--quiet', '-m', 'notes'])

      yield* fs.writeFileString(join(root, '.git/info/attributes'), '*.txt filter=broken\n')

      yield* git(root, ['config', 'filter.broken.required', 'true'])

      yield* git(root, ['config', 'filter.broken.smudge', `echo ${quoted(failure)} >&2; exit 1`])

      expect(yield* Effect.flip(createAllocation(allocation, 'HEAD'))).toMatchObject({
        _tag: 'GitFailure',
        output: expect.stringContaining(failure),
      })

      expect(starts('add', allocation.path)).toHaveLength(1)
      expect(yield* inspectAllocation(allocation)).toBe('Absent')
    }),
  ))

test('leaves a worktree unfinished after one failed unlock, and a new start replaces it', () =>
  run(
    Effect.gen(function* () {
      const { fs, head, hook, other, allocation } = yield* repository
      const { path } = allocation

      yield* hook(`mkdir -p ${quoted(other)}; cd ${quoted(other)}
echo initializing > locked; echo ${quoted(other)} > gitdir; echo ${head} > HEAD; : > commondir`)

      expect(yield* Effect.flip(createAllocation(allocation, head))).toMatchObject({
        _tag: 'GitFailure',
        args: ['worktree', 'unlock', path],
      })

      expect(starts('unlock', path)).toHaveLength(1)
      expect(yield* inspectAllocation(allocation)).toBe('Unfinished')

      yield* hook('')

      yield* fs.remove(other, { recursive: true })

      yield* discardAllocation(allocation, 'Unfinished')

      yield* createAllocation(allocation, head)

      expect(yield* inspectAllocation(allocation)).toBe('Owned')
    }),
  ))

test('leaves alone a directory that appears at its path before the add is repeated', () =>
  run(
    Effect.gen(function* () {
      const { fs, base, head, allocation, changeRegistration, hookRuns } = yield* repository
      const directory = join(base, 'elsewhere')

      yield* fs.makeDirectory(directory)

      yield* fs.makeDirectory(join(base, 'worktrees'))

      yield* changeRegistration('', `ln -s ${quoted(directory)} ${quoted(allocation.path)}`)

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
        args: expect.arrayContaining(['worktree', 'add']),
      })

      expect(yield* fs.exists(join(admin, 'worktrees/worker/harness-worker'))).toBe(false)
      expect(yield* fs.readFileString(join(admin, 'worktrees/worker/locked'))).toBe('in use\n')
      expect(yield* inspectAllocation(allocation)).toBe('Foreign')
    }),
  ))

test.each(['Owned', 'Unfinished'] as const)(
  'does not repeat the failed removal of an %s worktree by its path',
  (state) =>
    run(
      Effect.gen(function* () {
        const { head, allocation, changeRegistration } = yield* repository

        yield* createAllocation(allocation, head)

        if (state === 'Unfinished') {
          yield* git(allocation.repository, [
            'worktree',
            'lock',
            '--reason',
            'harness task worktree of worker',
            allocation.path,
          ])
        }

        yield* changeRegistration('')

        expect(yield* Effect.flip(discardAllocation(allocation, state))).toMatchObject({
          _tag: 'GitFailure',
        })

        expect(yield* inspectAllocation(allocation)).toBe(state)
      }),
    ),
)
