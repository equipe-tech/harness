import { dirname, join, resolve } from 'node:path'

import { Data, Effect, FileSystem, Option } from 'effect'

import { optionalInfo } from './optional-path.ts'

export class UntrustedServerFile extends Data.TaggedError('UntrustedServerFile')<{
  readonly path: string
}> {
  override get message() {
    return `Harness does not trust ${JSON.stringify(this.path)}. It must belong to you, and no other user may read or change it.`
  }
}

const privateFileSize = 4096

const isPrivate = (info: FileSystem.File.Info) => {
  const user = process.getuid?.()

  return (
    (info.mode & 0o077) === 0 && (user === undefined || Option.getOrUndefined(info.uid) === user)
  )
}

export const requirePrivateDirectory = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* fs.stat(path)

  if (info.type !== 'Directory' || !isPrivate(info)) {
    return yield* new UntrustedServerFile({ path })
  }
})

const openPrivate = (path: string, options: { readonly flag: 'r' | 'a'; readonly mode?: number }) =>
  FileSystem.FileSystem.use((fs) => fs.open(path, { ...options, noFollow: true })).pipe(
    Effect.catchIf(
      ({ reason }) => reason._tag === 'BadResource' || reason._tag === 'PermissionDenied',
      () => Effect.fail(new UntrustedServerFile({ path })),
    ),
  )

export const readPrivateFile = (path: string) =>
  Effect.gen(function* () {
    const file = yield* openPrivate(path, { flag: 'r' })
    const info = yield* file.stat

    if (info.type !== 'File' || Number(info.size) > privateFileSize || !isPrivate(info)) {
      return yield* new UntrustedServerFile({ path })
    }

    const bytes = yield* file.readAlloc(privateFileSize)

    return Option.getOrElse(bytes, () => new Uint8Array())
  }).pipe(Effect.scoped)

const openAppend = Effect.fnUntraced(function* (path: string) {
  const file = yield* openPrivate(path, { flag: 'a', mode: 0o600 })
  const info = yield* file.stat

  if (info.type !== 'File' || !isPrivate(info)) {
    return yield* new UntrustedServerFile({ path })
  }

  return file
})

export const claimPrivateFile = (path: string) =>
  openAppend(path).pipe(Effect.asVoid, Effect.scoped)

export const appendPrivateFile = (path: string, text: string) =>
  openAppend(path).pipe(
    Effect.flatMap((file) => file.writeAll(new TextEncoder().encode(text))),
    Effect.scoped,
  )

const userFilePath = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, file: string) {
  if (resolve(file) !== file) {
    return yield* new UntrustedServerFile({ path: file })
  }

  const alias = ['/tmp', '/var'].find((path) => file.startsWith(`${path}/`))

  if (process.platform !== 'darwin' || !alias) {
    return file
  }

  const link = yield* fs.lstat(alias)

  if (
    link.type !== 'SymbolicLink' ||
    !Option.contains(link.uid, 0) ||
    ![`private${alias}`, `/private${alias}`].includes(yield* fs.readLink(alias))
  ) {
    return yield* new UntrustedServerFile({ path: alias })
  }

  return `/private${file}`
})

const trustedDirectory = (
  path: string,
  directory: string,
  info: FileSystem.File.Info,
  uid: number,
) => {
  if (info.type !== 'Directory') {
    return false
  }

  const owner = Option.getOrUndefined(info.uid)
  const writable = (info.mode & 0o022) !== 0

  if (path === directory || owner !== 0) {
    return owner === uid && !writable
  }

  return !writable || ((path === '/tmp' || path === '/private/tmp') && (info.mode & 0o1000) !== 0)
}

export const inspectUserFile = Effect.fnUntraced(function* (file: string, createParents: boolean) {
  const fs = yield* FileSystem.FileSystem
  const uid = process.getuid?.()

  if (uid === undefined) {
    return yield* new UntrustedServerFile({ path: file })
  }

  const target = yield* userFilePath(fs, file)
  const directory = dirname(target)
  let path = '/'

  for (const part of directory.split('/')) {
    path = join(path, part)

    const info = yield* fs.lstat(path).pipe(
      Effect.catchIf(
        (error) => createParents && error.reason._tag === 'NotFound',
        () => fs.makeDirectory(path, { mode: 0o700 }).pipe(Effect.andThen(fs.lstat(path))),
      ),
    )

    if (!trustedDirectory(path, directory, info, uid)) {
      return yield* new UntrustedServerFile({ path })
    }
  }

  const info = yield* optionalInfo(fs, target)

  if (
    info &&
    (info.type !== 'File' || !Option.contains(info.uid, uid) || (info.mode & 0o022) !== 0)
  ) {
    return yield* new UntrustedServerFile({ path: target })
  }

  return info
})
