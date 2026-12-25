import { dirname, join } from 'node:path'

import type { ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem, Option } from 'effect'

import { git } from './git-checkout.ts'
import type { GitFailure } from './git-checkout.ts'
import { TaskCheckoutRefused } from './task-snapshot.ts'

type Allocation = {
  readonly worker: ThreadId
  readonly repository: string
  readonly path: string
}

const marker = 'harness-worker'
const claim = (worker: ThreadId) => `harness task worktree of ${worker}`

const isLink = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readLink(path)).pipe(
    Effect.option,
    Effect.map(Option.isSome),
  )

const adminDirectory = (worktree: string) => git(worktree, ['rev-parse', '--absolute-git-dir'])

const registration = Effect.fnUntraced(function* ({ worker, repository, path }: Allocation) {
  const fs = yield* FileSystem.FileSystem
  const admin = yield* adminDirectory(path)
  const linked = (yield* fs.readFileString(join(admin, 'gitdir'))).trim()

  const registered =
    (yield* fs.realPath(dirname(admin))) === join(yield* fs.realPath(repository), 'worktrees') &&
    (yield* fs.realPath(dirname(linked))) === (yield* fs.realPath(path))

  if (!registered) {
    return 'Foreign' as const
  }

  const note = (name: string) =>
    fs.readFileString(join(admin, name)).pipe(
      Effect.map((text) => text.trim()),
      Effect.orElseSucceed(() => ''),
    )

  if ((yield* note('locked')) === claim(worker)) {
    return 'Unfinished' as const
  }

  return (yield* note(marker)) === worker ? ('Owned' as const) : ('Foreign' as const)
})

export const inspectAllocation = Effect.fnUntraced(function* (allocation: Allocation) {
  const fs = yield* FileSystem.FileSystem

  if (yield* isLink(allocation.path)) {
    return 'Foreign' as const
  }

  if (!(yield* fs.exists(allocation.path))) {
    return 'Absent' as const
  }

  if (!(yield* fs.exists(join(allocation.path, '.git')))) {
    const entries = yield* fs.readDirectory(allocation.path)

    return entries.length === 0 ? ('Absent' as const) : ('Foreign' as const)
  }

  return yield* registration(allocation).pipe(Effect.orElseSucceed(() => 'Foreign' as const))
})

const registrationReads = 5

const changingRegistration =
  /worktrees\/[^/\n]+\/commondir\b|Invalid path '[^'\n]+\/worktrees\/[^/'\n]+'/u

const repeatedWhile = (
  allocation: Allocation,
  state: 'Absent' | 'Unfinished',
  command: Effect.Effect<string, GitFailure>,
) =>
  Effect.retry(command, {
    times: registrationReads - 1,
    while: ({ output }) =>
      changingRegistration.test(output)
        ? Effect.map(inspectAllocation(allocation), (current) => current === state)
        : Effect.succeed(false),
  })

export const createAllocation = Effect.fnUntraced(function* (allocation: Allocation, head: string) {
  const { worker, repository, path } = allocation
  const fs = yield* FileSystem.FileSystem

  const add = git(repository, [
    'worktree',
    'add',
    '--force',
    '--lock',
    '--reason',
    claim(worker),
    '--detach',
    path,
    head,
  ])

  yield* repeatedWhile(allocation, 'Absent', add).pipe(
    Effect.catch((error) =>
      Effect.flatMap(inspectAllocation(allocation), (state) =>
        state === 'Unfinished'
          ? Effect.logWarning('A Git hook failed in a new task worktree.', { error })
          : Effect.fail(error),
      ),
    ),
  )

  yield* fs.writeFileString(join(yield* adminDirectory(path), marker), worker)

  yield* repeatedWhile(allocation, 'Unfinished', git(repository, ['worktree', 'unlock', path]))
})

export const discardAllocation = (
  { repository, path }: Allocation,
  state: 'Owned' | 'Unfinished',
) =>
  Effect.gen(function* () {
    if (state === 'Unfinished') {
      yield* git(repository, ['worktree', 'unlock', path])
    }

    yield* git(repository, ['worktree', 'remove', '--force', path])
  })

type Saved = Allocation & { readonly ready: boolean }

export const lostLink = Effect.fnUntraced(function* ({ ready, path }: Saved) {
  const fs = yield* FileSystem.FileSystem

  return (
    ready &&
    !(yield* isLink(path)) &&
    (yield* fs.exists(path)) &&
    !(yield* fs.exists(join(path, '.git')))
  )
})

export const presentWorktree = Effect.fnUntraced(function* (saved: Saved) {
  return saved.ready && (yield* inspectAllocation(saved)) === 'Owned'
})

export const refusedWorktree = Effect.fnUntraced(function* (saved: Saved) {
  const { path } = saved

  const reason =
    (yield* inspectAllocation(saved)) === 'Absent'
      ? `The worktree ${path} is gone.`
      : (yield* lostLink(saved))
        ? `The worktree ${path} lost its .git file.`
        : `The path ${path} does not hold the worktree that Harness created for this worker.`

  return yield* new TaskCheckoutRefused({ message: reason })
})
