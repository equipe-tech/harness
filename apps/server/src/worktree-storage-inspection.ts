import { basename, dirname, join, resolve } from 'node:path'

import type { StoragePolicy } from '@harness/contracts/workspace-repair'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Data, Effect, Option } from 'effect'
import type { FileSystem } from 'effect'

import { within } from './checkout-access.ts'
import { linkedDirectory, repository } from './checkout-repair-path.ts'
import { git, isLinkedWorktree, unreachable } from './git-checkout.ts'
import { jsonDigest } from './json-digest.ts'
import { backupChanges } from './worktree-backup-files.ts'
import { placementRoot } from './worktree-root.ts'

export type StorageTarget = { readonly project: string; readonly path: string }

class RetainedWorktree extends Data.TaggedError('RetainedWorktree') {}

class UnsafeCheckout extends Data.TaggedError('UnsafeCheckout')<{
  readonly reason: 'Unavailable' | 'Shared' | 'UncommittedChanges' | 'UnreachableCommits'
}> {}

const ensureSafe = (safe: boolean) =>
  safe ? Effect.void : Effect.fail(new UnsafeCheckout({ reason: 'Unavailable' }))

export const checkRepository = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  project: string,
  real: string,
) {
  const common = yield* repository(fs, project)

  return yield* linkedDirectory(fs, common, real)
})

export const registrationIdentity = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  real: string,
  admin: string,
) {
  let createdAt = 0

  const identifiers = yield* Effect.forEach([real, admin], (path) =>
    Effect.gen(function* () {
      const info = yield* fs.lstat(path)
      const inode = yield* Effect.fromOption(info.ino)
      const birthtime = Option.getOrNull(info.birthtime)

      yield* ensureSafe(info.type === 'Directory')

      createdAt = Math.max(createdAt, birthtime?.getTime() ?? Infinity)

      return [String(info.dev), String(inode), birthtime]
    }),
  )

  return { identity: jsonDigest(identifiers), createdAt }
})

export const archivedCheckout = Effect.fnUntraced(
  function* (
    fs: FileSystem.FileSystem,
    { cwd, project }: { readonly cwd: string; readonly project: string | null },
  ) {
    if (!project || project === cwd) {
      return null
    }

    const real = yield* fs.realPath(cwd)
    const admin = yield* checkRepository(fs, project, real)

    return (yield* registrationIdentity(fs, real, admin)).identity
  },
  Effect.orElseSucceed(() => 'Unverified'),
)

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

    if (yield* unreachable(real, head)) {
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

  yield* ensureSafe(yield* isLinkedWorktree(project, real))

  yield* ensureSafe((yield* git(real, ['rev-parse', '--show-toplevel'])) === real)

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
  const index = jsonDigest(entries)
  const losses = status ? ['UncommittedChanges' as const] : []
  const inspection = { _tag: 'Inspected', head, branch, index, status, losses } as const

  return { real, head, branch, identity, changes, inspection }
})

export const openRunPaths = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  catalog: ThreadCatalog['Service'],
) {
  const paths = new Set<string>()

  for (const directory of yield* catalog.openRunDirectories) {
    const cwd = yield* fs.realPath(directory).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === 'NotFound',
        () => Effect.succeed(directory),
      ),
    )

    paths.add(cwd)
  }

  return paths
})

export type StorageContext = {
  readonly fs: FileSystem.FileSystem
  readonly openRuns?: ReturnType<typeof openRunPaths>
  readonly catalog: ThreadCatalog['Service']
  readonly worktrees: (project: string) => string
  readonly canonical: (project: string, path: string) => Effect.Effect<Option.Option<string>>
}

export const storageUsers = Effect.fnUntraced(function* (
  { fs, catalog, canonical, worktrees, openRuns }: StorageContext,
  target: StorageTarget,
) {
  const { project, path } = target

  yield* ensureSafe(
    resolve(path) === path &&
      dirname(path) === (yield* placementRoot(catalog, worktrees, project, path)) &&
      project !== path,
  )

  const real = yield* Effect.fromOption(yield* canonical(project, path))
  const users = yield* catalog.archives.worktreeUsers(path, real)

  if (
    !users.length ||
    users.some((user) => user.cwd !== path || user.project !== project || user.archivedAt === null)
  ) {
    return yield* new UnsafeCheckout({ reason: 'Shared' })
  }

  for (const cwd of yield* openRuns ?? openRunPaths(fs, catalog)) {
    if (cwd === real || within(real, cwd)) {
      return yield* new UnsafeCheckout({ reason: 'Shared' })
    }
  }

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

  const admin = yield* checkRepository(context.fs, project, real)
  const archived = yield* registrationIdentity(context.fs, real, admin)

  yield* ensureSafe(
    users.every(({ archivedCheckout: observed, archivedAt }) =>
      observed === null
        ? archivedAt !== null &&
          archived.createdAt < archivedAt &&
          basename(admin) === basename(real)
        : observed === archived.identity,
    ),
  )

  const checkout = yield* storageCheckout(context.fs, target, real, policy.snapshotChanges)

  yield* ensureSafe(
    (yield* registrationIdentity(context.fs, real, admin)).identity === archived.identity,
  )

  const { identity, inspection, changes } = checkout

  const basis = jsonDigest([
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

  const revision = jsonDigest([basis, inspection.status, [...changes]])

  return { ...checkout, revision, basis }
})
