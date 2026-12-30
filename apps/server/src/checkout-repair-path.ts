import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

import type { CheckoutFailure } from '@harness/contracts/workspace-repair'
import { Checkout, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Option, Schema } from 'effect'
import type { FileSystem, PlatformError } from 'effect'

import { git } from './git-checkout.ts'
import { optionalInfo } from './optional-path.ts'

export const conflict = () => new WorkspaceError({ reason: 'WorktreeConflict' })

const ioError = (message: string, fallback: CheckoutFailure) => {
  if (/ENOSPC|no space left|disk quota exceeded/iu.test(message)) {
    return new WorkspaceError({ reason: 'InsufficientDiskSpace' })
  }

  if (
    /EACCES|EPERM|permission denied|operation not permitted|read-only file system/iu.test(message)
  ) {
    return new WorkspaceError({ reason: 'PermissionDenied' })
  }

  return new WorkspaceError({ reason: fallback })
}

export const fileError = (error: PlatformError.PlatformError) =>
  error.reason._tag === 'PermissionDenied'
    ? new WorkspaceError({ reason: 'PermissionDenied' })
    : ioError(error.message, 'WorktreeConflict')

export const localGit = (
  project: string,
  args: ReadonlyArray<string>,
  fallback: CheckoutFailure = 'RepositoryUnavailable',
) =>
  git(project, [
    '--no-lazy-fetch',
    '--no-replace-objects',
    '-c',
    'core.hooksPath=/dev/null',
    ...args,
  ]).pipe(Effect.mapError(({ output }) => ioError(output, fallback)))

export const pathInfo = (fs: FileSystem.FileSystem, path: string) =>
  Effect.mapError(optionalInfo(fs, path), fileError)

export const isOid = Schema.is(
  Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u)),
)

export const isBranch = Schema.is(Checkout.cases.NewWorktree.fields.name)

const missingRoot = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, root: string) {
  let ancestor = dirname(root)

  while (!(yield* pathInfo(fs, ancestor))) {
    if (ancestor === dirname(ancestor)) {
      return yield* conflict()
    }

    ancestor = dirname(ancestor)
  }

  return join(
    yield* fs.realPath(ancestor).pipe(Effect.mapError(fileError)),
    relative(ancestor, root),
  )
})

export const directoryIdentity = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: string,
) {
  const stat = yield* fs.stat(path).pipe(Effect.mapError(fileError))
  const inode = Option.getOrUndefined(stat.ino)

  if (stat.type !== 'Directory' || inode === undefined) {
    return yield* conflict()
  }

  return String(stat.dev) + ':' + String(inode)
})

export const checkDestination = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: string,
) {
  if (
    !isAbsolute(path) ||
    path.includes('\0') ||
    path !== resolve(path) ||
    (yield* pathInfo(fs, path))?.type !== 'Directory' ||
    (yield* fs.realPath(path).pipe(Effect.mapError(fileError))) !== path
  ) {
    return yield* conflict()
  }
})

export const checkoutLocation = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  root: string,
  path: string,
) {
  if (!isAbsolute(path) || resolve(path) !== path) {
    return yield* conflict()
  }

  if (dirname(path) !== root) {
    yield* checkDestination(fs, path)

    return { real: path, present: true }
  }

  const info = yield* pathInfo(fs, path)
  const directory = yield* pathInfo(fs, root)

  const realRoot = directory
    ? yield* fs.realPath(root).pipe(Effect.mapError(fileError))
    : yield* missingRoot(fs, root)

  const real = join(realRoot, basename(path))

  if (info === undefined) {
    if (directory?.type === 'SymbolicLink') {
      return yield* conflict()
    }
  } else if (
    info.type !== 'Directory' ||
    (yield* fs.realPath(path).pipe(Effect.mapError(fileError))) !== real
  ) {
    return yield* conflict()
  }

  return { real, present: info !== undefined }
})

export const metadata = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, path: string) {
  const info = yield* pathInfo(fs, path)

  if (info?.type !== 'File' || info.size > 16_384n) {
    return yield* conflict()
  }

  const value = yield* fs.readFileString(path).pipe(Effect.mapError(fileError))

  return value.replace(/\r?\n$/u, '')
})

export const reflog = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, path: string) {
  const info = yield* pathInfo(fs, path)

  if (
    info?.type !== 'File' ||
    info.size > 8_388_608n ||
    (yield* fs.realPath(path).pipe(Effect.mapError(fileError))) !== path
  ) {
    return null
  }

  return yield* fs.readFileString(path).pipe(Effect.mapError(fileError))
})

export const repository = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, project: string) {
  const dot = join(project, '.git')
  const unavailable = new WorkspaceError({ reason: 'RepositoryUnavailable' })
  const info = yield* pathInfo(fs, dot)

  if (info?.type === 'Directory') {
    if ((yield* pathInfo(fs, join(dot, 'HEAD')))?.type !== 'File') {
      return yield* unavailable
    }

    return yield* fs.realPath(dot).pipe(Effect.mapError(fileError))
  }

  if (info?.type !== 'File') {
    return yield* unavailable
  }

  const common = yield* localGit(project, [
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  ])

  return yield* fs.realPath(common).pipe(Effect.mapError(fileError))
})

export const adminDirectory = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  common: string,
  admin: string,
) {
  if (
    dirname(admin) !== join(common, 'worktrees') ||
    (yield* fs.realPath(admin).pipe(Effect.mapError(fileError))) !== admin ||
    resolve(admin, yield* metadata(fs, join(admin, 'commondir'))) !== common ||
    (yield* pathInfo(fs, join(admin, 'index')))?.type !== 'File'
  ) {
    return yield* conflict()
  }

  return admin
})

export const linkedDirectory = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  common: string,
  path: string,
  original: string = path,
) {
  const pointer = yield* metadata(fs, join(path, '.git'))

  if (!pointer.startsWith('gitdir: ')) {
    return yield* conflict()
  }

  const admin = yield* adminDirectory(fs, common, resolve(original, pointer.slice(8)))

  if (resolve(admin, yield* metadata(fs, join(admin, 'gitdir'))) !== join(original, '.git')) {
    return yield* conflict()
  }

  return admin
})

export const linkedHead = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  common: string,
  path: string,
) {
  const admin = yield* linkedDirectory(fs, common, path)
  const head = yield* metadata(fs, join(admin, 'HEAD'))
  const branch = head.startsWith('ref: refs/heads/') ? head.slice('ref: refs/heads/'.length) : null

  if (branch === null ? !isOid(head) : !isBranch(branch)) {
    return yield* conflict()
  }

  let loose = head

  if (branch !== null) {
    const ref = join(common, 'refs', 'heads', branch)

    if (yield* pathInfo(fs, ref)) {
      loose = yield* metadata(fs, ref)

      if (!isOid(loose)) {
        return yield* conflict()
      }
    }
  }

  if (isOid(loose)) {
    const object = join(common, 'objects', loose.slice(0, 2), loose.slice(2))

    if ((yield* pathInfo(fs, object))?.type === 'File') {
      return { admin, path, branch, head: loose }
    }
  }

  const commit = yield* localGit(path, ['rev-parse', '--verify', 'HEAD^{commit}'], 'BranchMissing')

  return { admin, path, branch, head: commit }
})
