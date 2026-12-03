import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, rename, rmdir, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { fileErrorMessage, hasFileErrorCode } from '../file-error.ts'
import { checkFile, sameIdentity } from './patch-entry.ts'
import type { FileOrigin, Identity, PatchPlan, PatchStep } from './patch-entry.ts'

const writeBytes = async (file: FileHandle, bytes: Buffer) => {
  await file.writeFile(bytes)

  await file.truncate(bytes.length)
}

const verifyEntry = async (path: string, expected: Identity, directory = false) => {
  const info = await lstat(path)

  if (!sameIdentity(expected, info) || (directory && !info.isDirectory())) {
    throw new Error(`Filesystem identity changed after patch planning: ${path}`)
  }
}

const verifyMissing = async (path: string) => {
  const present = await lstat(path).catch((error: unknown) => {
    if (hasFileErrorCode(error, 'ENOENT')) {
      return undefined
    }

    throw error
  })

  if (present) {
    throw new Error(`Patch destination already exists: ${path}`)
  }
}

class PatchCommit {
  private readonly undo: Array<() => Promise<void>> = []
  private readonly deletions: Array<{ directory: string; backup: string; identity: Identity }> = []
  private readonly created = new Map<string, Identity>()

  constructor(
    private readonly parents: Map<string, Identity>,
    private readonly openFile: typeof open,
  ) {}

  private async verifyParents(path: string) {
    let directory = dirname(path)

    for (;;) {
      const identity = this.parents.get(directory)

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

  private async create(path: string, bytes: Buffer) {
    const file = await this.openFile(path, 'wx')

    try {
      const identity = await file.stat()

      this.created.set(path, identity)

      this.undo.push(async () => {
        await this.verifyParents(path)

        await verifyEntry(path, identity)

        await unlink(path)
      })

      await writeBytes(file, bytes)
    } finally {
      await file.close()
    }
  }

  private openExisting(path: string) {
    return this.openFile(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  }

  private async rewrite(path: string, original: FileOrigin, bytes: Buffer) {
    const file = await this.openExisting(path)

    try {
      checkFile(path, original.identity, await file.stat())

      this.undo.push(async () => {
        await this.verifyParents(path)

        const target = await this.openExisting(path)

        try {
          if (!sameIdentity(original.identity, await target.stat())) {
            throw new Error(`Cannot restore changed file: ${path}`)
          }

          await writeBytes(target, original.bytes)
        } finally {
          await target.close()
        }
      })

      await writeBytes(file, bytes)
    } finally {
      await file.close()
    }
  }

  private async makeDirectory(path: string) {
    await mkdir(path)

    const identity = await lstat(path)

    this.parents.set(path, identity)

    this.undo.push(async () => {
      await this.verifyParents(path)

      await verifyEntry(path, identity, true)

      await rmdir(path)

      this.parents.delete(path)
    })
  }

  private identity(path: string, original: Identity | undefined) {
    const identity = original ?? this.created.get(path)

    if (!identity) {
      throw new Error(`Missing patch entry: ${path}`)
    }

    return identity
  }

  private async move(path: string, destination: string, identity: Identity) {
    await this.verifyParents(destination)

    await verifyEntry(path, identity)

    await verifyMissing(destination)

    try {
      await rename(path, destination)
    } catch (error) {
      if (hasFileErrorCode(error, 'EXDEV')) {
        throw new Error(`Cannot move across filesystems: ${path} to ${destination}`, {
          cause: error,
        })
      }

      throw error
    }

    this.created.delete(path)

    this.created.set(destination, identity)

    this.undo.push(async () => {
      await this.verifyParents(destination)

      await this.verifyParents(path)

      await verifyEntry(destination, identity)

      await verifyMissing(path)

      await rename(destination, path)
    })
  }

  private async remove(path: string, identity: Identity) {
    const directory = await mkdtemp(join(dirname(path), '.harness-patch-'))

    const directoryIdentity = await lstat(directory)

    const backup = join(directory, 'original')

    this.parents.set(directory, directoryIdentity)

    this.undo.push(async () => {
      await this.verifyParents(backup)

      await rmdir(directory)
    })

    await this.verifyParents(backup)

    await verifyEntry(path, identity)

    await rename(path, backup)

    this.created.delete(path)

    this.deletions.push({ directory, backup, identity })

    this.undo.push(async () => {
      await this.verifyParents(backup)

      await verifyEntry(backup, identity)

      await verifyMissing(path)

      await rename(backup, path)
    })
  }

  async apply({ path, ...step }: PatchStep) {
    await this.verifyParents(path)

    switch (step.kind) {
      case 'create':
        return this.create(path, step.bytes)
      case 'write':
        return this.rewrite(path, step.original, step.bytes)
      case 'directory':
        return this.makeDirectory(path)
      case 'move':
        return this.move(path, step.destination, this.identity(path, step.original))
      case 'remove':
        return this.remove(path, this.identity(path, step.original))
    }
  }

  async rollback() {
    const failures: Array<string> = []

    for (const restore of this.undo.reverse()) {
      try {
        await restore()
      } catch (error) {
        failures.push(fileErrorMessage(error))
      }
    }

    return failures
  }

  async cleanup() {
    const warnings: Array<string> = []

    for (const { directory, backup, identity } of this.deletions) {
      try {
        await this.verifyParents(backup)

        await verifyEntry(backup, identity)

        await unlink(backup)

        await rmdir(directory)
      } catch (error) {
        warnings.push(`Could not clean up patch backup ${directory}: ${fileErrorMessage(error)}`)
      }
    }

    return warnings
  }
}

export const commitPatch = async ({ parents, steps }: PatchPlan, openFile = open) => {
  const commit = new PatchCommit(new Map(parents), openFile)

  try {
    for (const step of steps) {
      await commit.apply(step)
    }
  } catch (error) {
    const failures = await commit.rollback()

    const rollback = failures.length ? ` Rollback failed: ${failures.join('; ')}` : ''

    throw new Error(`Patch failed: ${fileErrorMessage(error)}.${rollback}`, { cause: error })
  }

  return commit.cleanup()
}
