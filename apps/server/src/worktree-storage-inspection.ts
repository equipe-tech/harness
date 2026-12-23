import { dirname, join, resolve } from 'node:path'

import type { StoragePolicy } from '@harness/contracts/workspace-repair'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Data, Effect, Option } from 'effect'
import type { FileSystem } from 'effect'

import { within } from './checkout-access.ts'
import { git, isLinkedWorktree } from './git-checkout.ts'
import { backupChanges } from './worktree-backup-files.ts'

export type StorageTarget = { readonly project: string; readonly path: string }

class RetainedWorktree extends Data.TaggedError('RetainedWorktree') {}

class UnsafeCheckout extends Data.TaggedError('UnsafeCheckout')<{
  readonly reason: 'Unavailable' | 'Shared' | 'UncommittedChanges' | 'UnreachableCommits'
}> {}

const ensureSafe = (safe: boolean) =>
  safe ? Effect.void : Effect.fail(new UnsafeCheckout({ reason: 'Unavailable' }))

export const revisionOf = (value: unknown) =>
  new Bun.CryptoHasher('sha256').update(JSON.stringify(value)).digest('hex')

export const checkRepository = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  project: string,
  real: string,
) {
  yield* ensureSafe(yield* isLinkedWorktree(project, real))

  const common = yield* git(project, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const admin = yield* git(real, ['rev-parse', '--absolute-git-dir'])
  const root = yield* git(real, ['rev-parse', '--show-toplevel'])

  yield* ensureSafe(root === real && dirname(admin) === join(common, 'worktrees'))

  yield* ensureSafe((yield* fs.realPath(admin)) === admin)

  yield* ensureSafe((yield* fs.lstat(join(real, '.git'))).type === 'File')

  yield* ensureSafe((yield* fs.lstat(join(admin, 'index'))).type === 'File')

  yield* ensureSafe(
    (yield* fs.readFileString(join(admin, 'gitdir'))).trimEnd() === join(real, '.git'),
  )

  return admin
})

const checkIdle = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, admin: string) {
  for (const marker of [
    'locked',
    'index.lock',
    'MERGE_HEAD',
    'rebase-merge',
    'rebase-apply',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'sequencer',
  ]) {
    yield* ensureSafe(!(yield* fs.exists(join(admin, marker))))
  }
})

const storageHead = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  real: string,
  admin: string,
  verifiedSnapshotBase?: string,
) {
  const head = yield* git(real, ['rev-parse', '--verify', 'HEAD'])
  const ref = (yield* fs.readFileString(join(admin, 'HEAD'))).trimEnd()
  const branch = ref.startsWith('ref: refs/heads/') ? ref.slice('ref: refs/heads/'.length) : null

  if (branch === null) {
    yield* ensureSafe(ref === head)

    if (head === verifiedSnapshotBase) {
      return { branch, head }
    }

    const holders = yield* git(real, [
      'for-each-ref',
      '--contains',
      head,
      '--count=1',
      '--format=%(refname)',
      'refs/heads',
      'refs/remotes',
      'refs/tags',
    ])

    if (!holders) {
      return yield* new UnsafeCheckout({ reason: 'UnreachableCommits' })
    }
  }

  return { branch, head }
})

export const storageCheckout = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  { project, path }: StorageTarget,
  real: string,
  snapshotChanges: boolean,
  verifiedSnapshotBase?: string,
) {
  const directory = yield* fs.lstat(real)
  const inode = yield* Effect.fromOption(directory.ino)
  const admin = yield* checkRepository(fs, project, real)

  yield* checkIdle(fs, admin)

  const { branch, head } = yield* storageHead(fs, real, admin, verifiedSnapshotBase)
  const entries = yield* git(real, ['ls-files', '--stage', '-v', '-z'])

  yield* ensureSafe(!entries.includes('�') && !/(?:^|\0)(?:[a-zS] |. 160000 )/u.test(entries))

  const status = yield* git(real, [
    '--no-optional-locks',
    '-c',
    'core.fsmonitor=false',
    'status',
    '--porcelain=v1',
    '-z',
    '--no-renames',
    '--untracked-files=all',
    '--ignore-submodules=none',
  ])

  if (status && !snapshotChanges) {
    return yield* new UnsafeCheckout({ reason: 'UncommittedChanges' })
  }

  const changes = yield* backupChanges(fs, real, head, status)
  const current = yield* fs.lstat(real)

  yield* ensureSafe((yield* fs.realPath(path)) === real)

  yield* ensureSafe(directory.dev === current.dev && Option.contains(current.ino, inode))

  const identity = [real, String(directory.dev), String(inode), admin]
  const index = revisionOf(entries)
  const losses = status ? ['UncommittedChanges' as const] : []
  const inspection = { _tag: 'Inspected', head, branch, index, status, losses } as const

  return { real, head, branch, identity, changes, inspection }
})

const checkOpenRuns = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  catalog: ThreadCatalog['Service'],
  real: string,
) {
  for (const directory of yield* catalog.openRunDirectories) {
    const cwd = yield* fs.realPath(directory).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === 'NotFound',
        () => Effect.succeed(directory),
      ),
    )

    if (cwd === real || within(real, cwd)) {
      return yield* new UnsafeCheckout({ reason: 'Shared' })
    }
  }
})

export type StorageContext = {
  readonly fs: FileSystem.FileSystem
  readonly catalog: ThreadCatalog['Service']
  readonly worktrees: (project: string) => string
  readonly canonical: (project: string, path: string) => Effect.Effect<Option.Option<string>>
}

export const storageUsers = Effect.fnUntraced(function* (
  { fs, catalog, canonical, worktrees }: StorageContext,
  target: StorageTarget,
) {
  const { project, path } = target

  yield* ensureSafe(
    resolve(path) === path && dirname(path) === worktrees(project) && project !== path,
  )

  const real = yield* Effect.fromOption(yield* canonical(project, path))
  const users = yield* catalog.archives.worktreeUsers(path, real)

  if (
    !users.length ||
    users.some((user) => user.cwd !== path || user.project !== project || user.archivedAt === null)
  ) {
    return yield* new UnsafeCheckout({ reason: 'Shared' })
  }

  yield* checkOpenRuns(fs, catalog, real)

  return { real, users }
})

export const inspectStorage = Effect.fnUntraced(function* (
  context: StorageContext,
  target: StorageTarget,
  policy: StoragePolicy,
  now?: number,
) {
  const { project, path } = target
  const { real, users } = yield* storageUsers(context, target)

  if (now !== undefined && policy.hours !== 'Keep' && policy.hours > 0) {
    const archivedAt = users.reduce((at, user) => Math.max(at, user.archivedAt ?? 0), 0)

    if (now < archivedAt + policy.hours * 3_600_000) {
      return yield* new RetainedWorktree()
    }
  }

  const checkout = yield* storageCheckout(context.fs, target, real, policy.snapshotChanges)
  const { identity, inspection, changes } = checkout

  const basis = revisionOf([
    project,
    path,
    policy.hours,
    policy.snapshotChanges,
    users.toSorted((a, b) => a.id.localeCompare(b.id)),
    identity,
    inspection.branch,
    inspection.head,
    inspection.index,
  ])

  const revision = revisionOf([basis, inspection.status, [...changes]])

  return { ...checkout, revision, basis }
})
