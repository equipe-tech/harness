import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { fileErrorMessage, hasFileErrorCode } from '../file-error.ts'
import type { FileChange, PatchPlan } from './patch-plan.ts'

type Stage = {
  readonly change: FileChange
  readonly directory: string
  readonly replacement: string
  readonly backup: string
}

const createDirectory = async (path: string) => {
  try {
    await mkdir(path)

    return true
  } catch (error) {
    if (hasFileErrorCode(error, 'EEXIST') && (await stat(path)).isDirectory()) {
      return false
    }

    throw error
  }
}

const writeReplacement = async ({ change, replacement }: Stage) => {
  if (change.kind === 'write') {
    await writeFile(replacement, change.contents, { flag: 'wx' })

    if (change.mode !== undefined) {
      await chmod(replacement, change.mode)
    }
  }
}

const installChange = async (
  { change, replacement, backup }: Stage,
  undo: Array<() => Promise<void>>,
) => {
  if (change.kind === 'delete') {
    if ((await lstat(change.path)).isDirectory()) {
      throw new Error(`Cannot delete directory: ${change.path}`)
    }

    await rename(change.path, backup)

    undo.push(() => rename(backup, change.path))
  } else if (change.existed) {
    await link(change.path, backup)

    await rename(replacement, change.path)

    undo.push(() => rename(backup, change.path))
  } else {
    await link(replacement, change.path)

    undo.push(() => unlink(change.path))
  }
}

const runCleanup = async (actions: ReadonlyArray<() => Promise<void>>) => {
  const errors: Array<string> = []

  for (const action of actions) {
    try {
      await action()
    } catch (error) {
      errors.push(fileErrorMessage(error))
    }
  }

  return errors
}

const stageParent = (path: string, directories: PatchPlan['directories']) => {
  let parent = dirname(path)

  while (directories.has(parent)) {
    parent = dirname(parent)
  }

  return parent
}

export const commitPatch = async ({ directories, changes }: PatchPlan) => {
  const stages: Array<Stage> = []
  const undo: Array<() => Promise<void>> = []

  const parentsToReplace: ReadonlyArray<FileChange> = [...directories].flatMap(([path, existed]) =>
    existed ? [{ kind: 'delete', path }] : [],
  )

  const removeStages = () =>
    runCleanup(
      stages.flatMap(({ backup, directory, replacement }) => [
        () => rm(replacement, { force: true }),
        () => rm(backup, { force: true }),
        () => rmdir(directory),
      ]),
    )

  try {
    for (const change of [...parentsToReplace, ...changes]) {
      const directory = await mkdtemp(
        join(stageParent(change.path, directories), '.harness-patch-'),
      )

      const stage = {
        change,
        directory,
        replacement: join(directory, 'new'),
        backup: join(directory, 'old'),
      }

      stages.push(stage)

      await writeReplacement(stage)
    }

    for (const stage of stages.slice(0, parentsToReplace.length)) {
      await installChange(stage, undo)
    }

    for (const path of directories.keys()) {
      if (await createDirectory(path)) {
        undo.push(() => rmdir(path))
      }
    }

    for (const stage of stages.slice(parentsToReplace.length)) {
      await installChange(stage, undo)
    }
  } catch (error) {
    const rollbackErrors = await runCleanup(undo.reverse())

    if (rollbackErrors.length) {
      throw new Error(
        `Patch failed: ${fileErrorMessage(error)}. Rollback failed: ${rollbackErrors.join('; ')}. Backups remain in ${stages.map(({ directory }) => directory).join(', ')}.`,
        { cause: error },
      )
    }

    const cleanupErrors = await removeStages()

    const detail = cleanupErrors.length ? ` Cleanup failed: ${cleanupErrors.join('; ')}.` : ''

    throw new Error(`Patch failed: ${fileErrorMessage(error)}.${detail}`, { cause: error })
  }

  return removeStages()
}
