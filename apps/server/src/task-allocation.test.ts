import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { git } from './git-checkout.ts'
import { run, runShell, threadProject } from './scenario.test-utils.ts'
import { createAllocation, discardAllocation, inspectAllocation } from './task-allocation.ts'
import { commit } from './worktree-placement.fixture.ts'

const repository = Effect.gen(function* () {
  const { cwd, directory, fs } = yield* threadProject
  const root = yield* fs.realPath(cwd)
  const hooks = join(root, 'hooks.log')

  yield* git(root, ['init', '--quiet', '--initial-branch=main'])

  yield* git(root, [...commit, '--quiet', '--allow-empty', '-m', 'initial'])

  yield* fs.writeFileString(
    join(root, '.git/hooks/post-checkout'),
    `#!/bin/sh\necho "$@" >> '${hooks}'\n`,
  )

  yield* fs.chmod(join(root, '.git/hooks/post-checkout'), 0o755)

  const head = yield* git(root, ['rev-parse', 'HEAD'])

  const allocation = {
    worker: ThreadId.make('worker'),
    repository: join(root, '.git'),
    path: join(yield* fs.realPath(directory), 'worktrees/worker'),
  }

  const changeRegistration = Effect.fnUntraced(function* (firstRead: string) {
    const admin = join(root, '.git/worktrees/other')

    yield* fs.makeDirectory(admin, { recursive: true })

    yield* fs.writeFileString(join(admin, 'locked'), 'initializing\n')

    yield* fs.writeFileString(join(admin, 'gitdir'), `${directory}/other/.git\n`)

    yield* fs.writeFileString(join(admin, 'HEAD'), `${head}\n`)

    yield* fs.writeFileString(join(root, 'complete'), '../..\n')

    yield* runShell(`mkfifo '${admin}/commondir'`, root)

    return yield* Effect.forkScoped(
      runShell(
        `exec 3> '${admin}/commondir'; mv complete '${admin}/commondir'; printf '${firstRead}' >&3`,
        root,
      ),
    )
  })

  return { fs, hooks, head, allocation, changeRegistration }
})

test.each([
  ['writes', ''],
  ['removes', '../gone/../..'],
])(
  'adds a worktree and runs its hook once while Git %s another registration',
  (_change, firstRead) =>
    run(
      Effect.gen(function* () {
        const { fs, hooks, head, allocation, changeRegistration } = yield* repository

        yield* changeRegistration(firstRead)

        yield* createAllocation(allocation, head)

        expect(yield* inspectAllocation(allocation)).toBe('Owned')
        expect(yield* fs.readFileString(hooks)).toBe(`${'0'.repeat(40)} ${head} 1\n`)
      }),
    ),
)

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
