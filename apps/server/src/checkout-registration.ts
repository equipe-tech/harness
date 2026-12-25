import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

import type { ThreadId } from '@harness/contracts/ids'
import type { SavedThread } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'
import type { FileSystem } from 'effect'

import {
  conflict,
  directoryIdentity,
  fileError,
  linkedHead,
  metadata,
  pathInfo,
  repository,
} from './checkout-repair-path.ts'

export type PlacedThread = SavedThread & { readonly id: ThreadId }

const checkoutReceipt = (admin: string, thread: PlacedThread) => {
  const owner = new Bun.CryptoHasher('sha256').update(thread.coordinator ?? thread.id).digest('hex')

  return join(admin, 'harness-checkout-' + owner)
}

export const rememberWorktree = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  thread: PlacedThread,
  project: string,
) {
  const common = yield* repository(fs, project)
  const path = yield* fs.realPath(thread.cwd).pipe(Effect.mapError(fileError))
  const { admin } = yield* linkedHead(fs, common, path)
  const file = checkoutReceipt(admin, thread)

  if (!(yield* pathInfo(fs, file))) {
    const identity = yield* directoryIdentity(fs, path)

    yield* fs.writeFileString(file, identity, { flag: 'wx' }).pipe(Effect.mapError(fileError))
  }
})

const replacePointer = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  file: string,
  before: string,
  after: string,
) {
  const lock = file + '.lock'

  yield* fs.writeFileString(lock, after, { flag: 'wx' }).pipe(Effect.mapError(fileError))

  yield* Effect.gen(function* () {
    if (
      (yield* pathInfo(fs, file))?.type !== 'File' ||
      (yield* fs.readFileString(file).pipe(Effect.mapError(fileError))) !== before
    ) {
      return yield* conflict()
    }

    yield* fs.rename(lock, file).pipe(Effect.mapError(fileError))
  }).pipe(Effect.onError(() => fs.remove(lock).pipe(Effect.ignore)))
})

const changePointer = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  file: string,
  previous: string,
  next: string,
) {
  const before = yield* fs.readFileString(file).pipe(Effect.mapError(fileError))

  if (before.replace(/\r?\n$/u, '') !== previous) {
    return yield* conflict()
  }

  const after = next + '\n'

  return {
    apply: replacePointer(fs, file, before, after),
    undo: replacePointer(fs, file, after, before),
  }
})

const adminDirectory = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  common: string,
  admin: string,
) {
  if (
    dirname(admin) !== join(common, 'worktrees') ||
    (yield* fs.realPath(admin).pipe(Effect.mapError(fileError))) !== admin ||
    resolve(admin, yield* metadata(fs, join(admin, 'commondir'))) !== common ||
    (yield* pathInfo(fs, join(admin, 'index')))?.type !== 'File' ||
    (yield* pathInfo(fs, join(admin, 'locked')))
  ) {
    return yield* conflict()
  }

  return admin
})

export const worktreeRegistration = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  thread: PlacedThread,
  common: string,
  path: string,
) {
  const dot = join(path, '.git')
  const pointer = yield* metadata(fs, dot)

  if (!pointer.startsWith('gitdir: ') || (yield* pathInfo(fs, thread.cwd))) {
    return yield* conflict()
  }

  const admin = yield* adminDirectory(fs, common, resolve(path, pointer.slice(8)))
  const file = checkoutReceipt(admin, thread)
  const recorded = yield* pathInfo(fs, file)
  const identity = yield* directoryIdentity(fs, path)

  if (recorded && (yield* metadata(fs, file)) !== identity) {
    return yield* conflict()
  }

  const back = join(admin, 'gitdir')
  const previous = yield* metadata(fs, back)
  const target = resolve(admin, previous)

  if (target === dot && recorded) {
    return { admin, identity, change: undefined }
  }

  const parent = yield* fs.realPath(dirname(thread.cwd)).pipe(Effect.mapError(fileError))

  if (target !== join(parent, basename(thread.cwd), '.git')) {
    return yield* conflict()
  }

  const next = isAbsolute(previous) ? dot : relative(admin, dot)
  const change = yield* changePointer(fs, back, previous, next)

  return { admin, identity, change }
})

export const projectRegistration = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  project: string,
  cwd: string,
  path: string,
) {
  const common = yield* repository(fs, path)

  if ((yield* pathInfo(fs, cwd))?.type !== 'Directory') {
    return yield* conflict()
  }

  const real = yield* fs.realPath(cwd).pipe(Effect.mapError(fileError))
  const dot = join(real, '.git')
  const previous = yield* metadata(fs, dot)
  const old = resolve(real, previous.slice(8))

  if (!previous.startsWith('gitdir: ')) {
    return yield* conflict()
  }

  const admin = yield* adminDirectory(fs, common, join(common, 'worktrees', basename(old)))

  if (resolve(admin, yield* metadata(fs, join(admin, 'gitdir'))) !== dot) {
    return yield* conflict()
  }

  if (old === admin) {
    return undefined
  }

  const parent = yield* fs.realPath(dirname(project)).pipe(Effect.mapError(fileError))

  if (dirname(old) !== join(parent, basename(project), '.git', 'worktrees')) {
    return yield* conflict()
  }

  return yield* changePointer(fs, dot, previous, 'gitdir: ' + admin)
})
