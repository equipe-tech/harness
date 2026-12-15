import { dirname, join, resolve } from 'node:path'

import { Effect, FileSystem, Option } from 'effect'

import { ServiceError } from './service-manager.ts'

const unsafePath = (path: string) =>
  new ServiceError({
    message: `Unsafe Harness service registration path: ${JSON.stringify(path)}.`,
  })

const registrationPath = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, file: string) {
  if (file === '/' || resolve(file) !== file || file.includes('\0')) {
    return yield* unsafePath(file)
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
    return yield* unsafePath(alias)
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

export const prepareRegistration = Effect.fnUntraced(function* (file: string, install: boolean) {
  const fs = yield* FileSystem.FileSystem
  const uid = process.getuid?.()

  if (uid === undefined) {
    return yield* unsafePath(file)
  }

  const registration = yield* registrationPath(fs, file)
  const directory = dirname(registration)
  let path = '/'

  for (const part of directory.split('/')) {
    path = join(path, part)

    const info = yield* fs.lstat(path).pipe(
      Effect.catchIf(
        (error) => install && error.reason._tag === 'NotFound',
        () => fs.makeDirectory(path, { mode: 0o700 }).pipe(Effect.andThen(fs.lstat(path))),
      ),
    )

    if (!trustedDirectory(path, directory, info, uid)) {
      return yield* unsafePath(path)
    }
  }

  const info = yield* fs.lstat(registration).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === 'NotFound',
      () => Effect.succeed(undefined),
    ),
  )

  if (
    info &&
    (info.type !== 'File' || !Option.contains(info.uid, uid) || (info.mode & 0o022) !== 0)
  ) {
    return yield* unsafePath(registration)
  }
})
