import { constants } from 'node:fs'
import type { Stats } from 'node:fs'
import { lstat, open, readlink } from 'node:fs/promises'

import { hasFileErrorCode } from '../file-error.ts'

export type Identity = { readonly dev: number; readonly ino: number }

export type FileMetadata = Identity & {
  readonly mode: number
  readonly uid: number
  readonly gid: number
  readonly size: number
  readonly mtimeMs: number
}

export type Missing = { readonly kind: 'missing' }

export type Directory = { readonly kind: 'directory'; readonly identity: Identity }

export type LinkEntry = {
  readonly kind: 'link'
  readonly identity: Identity
  readonly target: string
}

export type FileEntry = { readonly kind: 'file'; readonly identity: FileMetadata }

export type DiskEntry = Missing | Directory | LinkEntry | FileEntry | { readonly kind: 'special' }

export type Original =
  | Missing
  | LinkEntry
  | { readonly kind: 'file'; readonly identity: FileMetadata; readonly bytes: Buffer }

type After =
  | Missing
  | { readonly kind: 'directory' }
  | {
      readonly kind: 'text'
      readonly bytes: Buffer
      readonly mode: number | undefined
      readonly owner: FileMetadata | undefined
    }

export type PatchPlan = {
  readonly changes: ReadonlyArray<{
    readonly path: string
    readonly before: Original
    readonly after: After
  }>
  readonly parents: ReadonlyMap<string, Identity>
  readonly lockKeys: ReadonlySet<string>
}

export const missing: Missing = { kind: 'missing' }
export const maxPatchFileBytes = 4 * 1024 * 1024
export const maxPatchPlanBytes = 16 * 1024 * 1024

export const sameIdentity = (left: Identity, right: Identity) =>
  left.dev === right.dev && left.ino === right.ino

export const fileKey = ({ dev, ino }: Identity) => `inode:${dev}:${ino}`

export const fileMetadata = ({ dev, ino, mode, uid, gid, size, mtimeMs }: Stats): FileMetadata => ({
  dev,
  ino,
  mode: mode & 0o777,
  uid,
  gid,
  size,
  mtimeMs,
})

export const inspect = async (path: string): Promise<DiskEntry> => {
  const info = await lstat(path).catch((error: unknown) => {
    if (hasFileErrorCode(error, 'ENOENT')) {
      return undefined
    }

    throw error
  })

  if (!info) {
    return missing
  }

  const identity = { dev: info.dev, ino: info.ino }

  if (info.isDirectory()) {
    return { kind: 'directory', identity }
  }

  if (info.isFile()) {
    return { kind: 'file', identity: fileMetadata(info) }
  }

  if (info.isSymbolicLink()) {
    return { kind: 'link', identity, target: await readlink(path) }
  }

  return { kind: 'special' }
}

export const checkFile = (path: string, expected: FileMetadata, actual: Stats) => {
  if (
    !actual.isFile() ||
    !sameIdentity(expected, actual) ||
    expected.size !== actual.size ||
    expected.mtimeMs !== actual.mtimeMs ||
    expected.mode !== (actual.mode & 0o777) ||
    expected.uid !== actual.uid ||
    expected.gid !== actual.gid
  ) {
    throw new Error(`File changed after patch planning: ${path}`)
  }
}

export const readOriginal = async (
  path: string,
  expected: FileMetadata,
  limit: number,
  signal: AbortSignal,
) => {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)

  try {
    const info = await file.stat()

    checkFile(path, expected, info)

    if (info.size > limit) {
      throw new Error(
        `Patch byte budget exceeded reading ${path} (limit ${limit} bytes). Split the patch or use a smaller file.`,
      )
    }

    const buffer = Buffer.alloc(info.size + 1)
    let length = 0

    while (length < buffer.length) {
      signal.throwIfAborted()

      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length)

      if (bytesRead === 0) {
        break
      }

      length += bytesRead
    }

    checkFile(path, expected, await file.stat())

    if (length !== info.size) {
      throw new Error(`File changed while reading for patch: ${path}`)
    }

    return buffer.subarray(0, length)
  } finally {
    await file.close()
  }
}

export const checkMovePermissions = (
  moveTo: string,
  sourceMode: number | undefined,
  from: FileMetadata | undefined,
  to: DiskEntry | undefined,
) => {
  if (!from || to?.kind !== 'file') {
    return
  }

  if (sameIdentity(from, to.identity)) {
    return
  }

  if (
    (to.identity.mode & ~(sourceMode ?? from.mode)) !== 0 ||
    from.uid !== to.identity.uid ||
    from.gid !== to.identity.gid
  ) {
    throw new Error(`Move destination has different access permissions: ${moveTo}`)
  }
}
