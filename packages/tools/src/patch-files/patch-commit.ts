import { constants } from 'node:fs'
import { lstat, mkdir, open, rmdir, symlink, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { dirname } from 'node:path'

import { fileErrorMessage } from '../file-error.ts'
import { checkFile, inspect, sameIdentity } from './patch-entry.ts'
import type { FileMetadata, Identity, Original, PatchPlan } from './patch-entry.ts'

type Undo = Array<() => Promise<void>>

const writeBytes = async (file: FileHandle, bytes: Buffer) => {
  await file.writeFile(bytes)

  await file.truncate(bytes.length)
}

const openExisting = (path: string) =>
  open(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)

const verifyEntry = async (path: string, expected: Identity, directory = false) => {
  const info = await lstat(path)

  if (!sameIdentity(expected, info) || (directory && !info.isDirectory())) {
    throw new Error(`Filesystem identity changed after patch planning: ${path}`)
  }
}

const verifyParents = async (path: string, parents: ReadonlyMap<string, Identity>) => {
  let directory = dirname(path)

  for (;;) {
    const identity = parents.get(directory)

    if (!identity) {
      throw new Error(`Missing validated parent for ${path}: ${directory}`)
    }

    await verifyEntry(directory, identity, true)

    const parent = dirname(directory)

    if (parent === directory) {
      return
    }

    directory = parent
  }
}

const removeNewFile = async (path: string, identity: Identity) => {
  await verifyEntry(path, identity)

  await unlink(path)
}

const createFile = async (
  path: string,
  bytes: Buffer,
  mode: number | undefined,
  checkParent: () => Promise<void>,
  undo: Undo,
  owner?: FileMetadata,
) => {
  await checkParent()

  const file = await open(path, 'wx', 0o600)

  try {
    const identity = await file.stat()

    undo.push(async () => {
      await checkParent()

      await removeNewFile(path, identity)
    })

    await checkParent()

    await verifyEntry(path, identity)

    if (owner && (owner.uid !== identity.uid || owner.gid !== identity.gid)) {
      await file.chown(owner.uid, owner.gid)
    }

    await writeBytes(file, bytes)

    await checkParent()

    await verifyEntry(path, identity)

    await file.chmod(mode ?? 0o666 & ~process.umask())
  } finally {
    await file.close()
  }
}

const rewrite = async (
  path: string,
  before: Extract<Original, { kind: 'file' }>,
  bytes: Buffer,
  checkParent: () => Promise<void>,
  undo: Undo,
) => {
  const file = await openExisting(path)

  try {
    checkFile(path, before.identity, await file.stat())

    undo.push(async () => {
      await checkParent()

      const target = await openExisting(path)

      try {
        if (!sameIdentity(before.identity, await target.stat())) {
          throw new Error(`Cannot restore changed file: ${path}`)
        }

        await writeBytes(target, before.bytes)
      } finally {
        await target.close()
      }
    })

    await writeBytes(file, bytes)
  } finally {
    await file.close()
  }
}

const remove = async (
  path: string,
  before: Exclude<Original, { kind: 'missing' }>,
  checkParent: () => Promise<void>,
  undo: Undo,
) => {
  await verifyEntry(path, before.identity)

  await unlink(path)

  undo.push(async () => {
    await checkParent()

    if (before.kind === 'link') {
      await symlink(before.target, path)
    } else {
      await createFile(path, before.bytes, before.identity.mode, checkParent, [], before.identity)
    }
  })
}

const install = async (
  { path, before, after }: PatchPlan['changes'][number],
  parents: Map<string, Identity>,
  undo: Undo,
) => {
  const checkParent = () => verifyParents(path, parents)

  await checkParent()

  if (before.kind === 'file' && after.kind === 'text') {
    await rewrite(path, before, after.bytes, checkParent, undo)

    return
  }

  if (before.kind !== 'missing') {
    await remove(path, before, checkParent, undo)
  }

  switch (after.kind) {
    case 'text':
      await createFile(path, after.bytes, after.mode, checkParent, undo, after.owner)

      break
    case 'directory': {
      await mkdir(path)

      const entry = await inspect(path)

      if (entry.kind !== 'directory') {
        throw new Error(`Directory changed during patch: ${path}`)
      }

      parents.set(path, entry.identity)

      undo.push(async () => {
        await checkParent()

        await verifyEntry(path, entry.identity, true)

        await rmdir(path)

        parents.delete(path)
      })

      break
    }
    case 'missing':
      break
  }
}

export const commitPatch = async ({ parents, changes }: PatchPlan) => {
  const undo: Undo = []
  const verifiedParents = new Map(parents)
  const order = { directory: 0, text: 1, missing: 2 }

  try {
    for (const change of changes.toSorted((a, b) => order[a.after.kind] - order[b.after.kind])) {
      await install(change, verifiedParents, undo)
    }
  } catch (error) {
    const failures: Array<string> = []

    for (const restore of undo.reverse()) {
      try {
        await restore()
      } catch (error) {
        failures.push(fileErrorMessage(error))
      }
    }

    const rollback = failures.length ? ` Rollback failed: ${failures.join('; ')}` : ''

    throw new Error(`Patch failed: ${fileErrorMessage(error)}.${rollback}`, { cause: error })
  }
}
