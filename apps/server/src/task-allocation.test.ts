import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { git } from './git-checkout.ts'
import { run, runShell, threadProject } from './scenario.test-utils.ts'
import { createAllocation, inspectAllocation } from './task-allocation.ts'
import { commit } from './worktree-placement.fixture.ts'

const repository = Effect.gen(function* () {
  const { cwd, directory, fs } = yield* threadProject
  const root = yield* fs.realPath(cwd)
  const base = yield* fs.realPath(directory)
  const admin = join(root, '.git')
  const log = join(base, 'hooks.log')
  const other = join(admin, 'worktrees/other')

  yield* git(root, ['init', '--quiet', '--initial-branch=main'])

  yield* git(root, [...commit, '--quiet', '--allow-empty', '-m', 'initial'])

  const head = yield* git(root, ['rev-parse', 'HEAD'])

  const hook = (script: string) =>
    Effect.gen(function* () {
      const path = join(admin, 'hooks/post-checkout')

      yield* fs.writeFileString(path, `#!/bin/sh\necho "$@" >> '${log}'\n${script}\n`)

      yield* fs.chmod(path, 0o755)
    })

  const register = `mkdir -p '${other}'
echo initializing > '${other}/locked'
echo '${base}/other/.git' > '${other}/gitdir'
echo '${head}' > '${other}/HEAD'
mkfifo '${other}/commondir'`

  const finishRegistration = (firstRead: string, meanwhile = ':') => `exec 3> '${other}/commondir'
${meanwhile}
echo ../.. > '${base}/commondir'
mv '${base}/commondir' '${other}/commondir'
printf '${firstRead}' >&3`

  yield* hook('')

  return {
    fs,
    base,
    head,
    hook,
    allocation: {
      worker: ThreadId.make('worker'),
      repository: admin,
      path: join(base, 'worktrees/worker'),
    },
    hookRuns: fs.readFileString(log).pipe(Effect.orElseSucceed(() => '')),
    ranOnce: `${'0'.repeat(40)} ${head} 1\n`,
    registerDuringHook: (meanwhile?: string) =>
      `${register}\n(${finishRegistration('', meanwhile)}) > /dev/null 2>&1 &`,
    changeRegistration: (firstRead: string, meanwhile?: string) =>
      Effect.andThen(
        runShell(register, root),
        Effect.forkScoped(runShell(finishRegistration(firstRead, meanwhile), root)),
      ),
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

test('unlocks a new worktree while Git writes another registration', () =>
  run(
    Effect.gen(function* () {
      const { head, hook, allocation, registerDuringHook, hookRuns, ranOnce } = yield* repository

      yield* hook(registerDuringHook())

      yield* createAllocation(allocation, head)

      expect(yield* inspectAllocation(allocation)).toBe('Owned')
      expect(yield* hookRuns).toBe(ranOnce)
    }),
  ))

test('does not repeat a hook that fails with the error of a changing registration', () =>
  run(
    Effect.gen(function* () {
      const { head, hook, allocation, hookRuns, ranOnce } = yield* repository

      yield* hook(`echo 'fatal: failed to read worktrees/other/commondir' >&2\nexit 1`)

      yield* createAllocation(allocation, head)

      expect(yield* inspectAllocation(allocation)).toBe('Owned')
      expect(yield* hookRuns).toBe(ranOnce)
    }),
  ))

test('leaves alone a directory that appears at its path before the add is repeated', () =>
  run(
    Effect.gen(function* () {
      const { fs, base, head, allocation, changeRegistration, hookRuns } = yield* repository
      const directory = join(base, 'elsewhere')

      yield* fs.makeDirectory(directory)

      yield* fs.makeDirectory(join(base, 'worktrees'))

      yield* changeRegistration('', `ln -s '${directory}' '${allocation.path}'`)

      expect(yield* Effect.flip(createAllocation(allocation, head))).toMatchObject({
        _tag: 'GitFailure',
      })

      expect(yield* fs.readDirectory(directory)).toEqual([])
      expect(yield* fs.readLink(allocation.path)).toBe(directory)
      expect(yield* hookRuns).toBe('')
    }),
  ))

test('keeps the lock of another program that takes the path before the unlock is repeated', () =>
  run(
    Effect.gen(function* () {
      const { fs, head, hook, allocation, registerDuringHook } = yield* repository
      const lock = join(allocation.repository, 'worktrees/worker/locked')

      yield* hook(registerDuringHook(`echo 'in use' > '${lock}'`))

      expect(yield* Effect.flip(createAllocation(allocation, head))).toMatchObject({
        _tag: 'GitFailure',
      })

      expect(yield* fs.readFileString(lock)).toBe('in use\n')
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
