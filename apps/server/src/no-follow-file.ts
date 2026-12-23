import { constants, open } from 'node:fs/promises'
import { platform } from 'node:os'
import { basename, dirname, resolve } from 'node:path'

import { Effect } from 'effect'

const darwinNoFollowAny = 0x20_00_00_00
const linuxDirectoryPath = 0x20_00_00
const readFlags = constants.O_RDONLY | constants.O_NONBLOCK
const linuxDirectoryFlags = constants.O_DIRECTORY | constants.O_NOFOLLOW | linuxDirectoryPath
const linuxFileFlags = constants.O_NOFOLLOW | readFlags

const openFromRoot = async (path: string) => {
  if (!path.startsWith('/') || resolve(path) !== path || path === '/') {
    throw new Error('Expected a normalized absolute file path')
  }

  if (platform() === 'darwin') {
    return open(path, readFlags | darwinNoFollowAny)
  }

  if (platform() !== 'linux') {
    throw new Error('Link-safe file resolution is unavailable')
  }

  let directory = await open('/', linuxDirectoryFlags)

  try {
    for (const name of dirname(path).split('/').filter(Boolean)) {
      const parent = directory

      directory = await open(`/proc/self/fd/${parent.fd}/${name}`, linuxDirectoryFlags)

      await parent.close()
    }

    return await open(`/proc/self/fd/${directory.fd}/${basename(path)}`, linuxFileFlags)
  } finally {
    await directory.close()
  }
}

export const openNoFollow = (path: string) =>
  Effect.acquireRelease(
    Effect.tryPromise(() => openFromRoot(path)),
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
