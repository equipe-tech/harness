import { constants, open } from 'node:fs/promises'
import { platform } from 'node:os'
import { basename, dirname, resolve } from 'node:path'

import { Effect } from 'effect'

const darwinNoFollowAny = 0x20_00_00_00
const linuxDirectoryPath = 0x20_00_00
const readFlags = constants.O_RDONLY | constants.O_NONBLOCK
const linuxDirectoryFlags = constants.O_DIRECTORY | constants.O_NOFOLLOW | linuxDirectoryPath
const linuxFileFlags = constants.O_NOFOLLOW | readFlags

const childPath = (fd: number, name: string) =>
  Buffer.concat([Buffer.from(`/proc/self/fd/${fd}/`), Buffer.from(name, 'latin1')])

const openFromRoot = async (path: string, metadata = false) => {
  if (!path.startsWith('/') || resolve(path) !== path || path === '/') {
    throw new Error('Expected a normalized absolute file path')
  }

  if (platform() === 'darwin') {
    const flags = metadata ? constants.O_SYMLINK : 0

    return open(Buffer.from(path, 'latin1'), readFlags | darwinNoFollowAny | flags)
  }

  if (platform() !== 'linux') {
    throw new Error('Link-safe file resolution is unavailable')
  }

  let directory = await open('/', linuxDirectoryFlags)

  try {
    for (const name of dirname(path).split('/').filter(Boolean)) {
      const parent = directory

      directory = await open(childPath(parent.fd, name), linuxDirectoryFlags)

      await parent.close()
    }

    const flags = metadata ? constants.O_NOFOLLOW | linuxDirectoryPath : linuxFileFlags

    return await open(childPath(directory.fd, basename(path)), flags)
  } finally {
    await directory.close()
  }
}

export const openNoFollow = (path: string) =>
  Effect.acquireRelease(
    Effect.tryPromise(() => openFromRoot(Buffer.from(path).toString('latin1'))),
    (file) => Effect.promise(() => file.close()),
  )

export const checkoutMetadata = (root: string, path: string) =>
  Effect.acquireRelease(
    Effect.tryPromise(() => openFromRoot(`${Buffer.from(root).toString('latin1')}/${path}`, true)),
    (file) => Effect.promise(() => file.close()),
  )

export const readFilePrefix = (
  file: { readonly read: (buffer: Uint8Array) => Promise<{ readonly bytesRead: number }> },
  limit: number,
) =>
  Effect.gen(function* () {
    const bytes = new Uint8Array(limit)
    let length = 0

    while (length < limit) {
      const { bytesRead } = yield* Effect.tryPromise(() => file.read(bytes.subarray(length)))

      if (bytesRead === 0) {
        break
      }

      length += bytesRead
    }

    return bytes.subarray(0, length)
  })
