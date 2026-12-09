import { basename, dirname } from 'node:path'

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import type { FileSystem } from 'effect'

import { unavailable } from './workspace-unavailable.ts'

const claimFolder = (fs: FileSystem.FileSystem, target: string) =>
  fs.makeDirectory(dirname(target), { recursive: true }).pipe(
    Effect.andThen(fs.makeDirectory(target)),
    Effect.mapError((error) =>
      error.reason._tag === 'AlreadyExists'
        ? new WorkspaceError({ reason: 'InvalidInput' })
        : unavailable(),
    ),
  )

const removed = (fs: FileSystem.FileSystem, path: string, recursive: boolean) =>
  fs.remove(path, { recursive, force: true }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )

export const stageFolder = (fs: FileSystem.FileSystem, target: string) =>
  claimFolder(fs, target).pipe(
    Effect.andThen(
      fs.makeTempDirectory({ directory: dirname(target), prefix: `.${basename(target)}-` }).pipe(
        Effect.mapError(unavailable),
        Effect.onError(() => removed(fs, target, false)),
      ),
    ),
  )

export const discardStaging = (fs: FileSystem.FileSystem, staging: string, target: string) =>
  Effect.gen(function* () {
    const stagingRemoved = yield* removed(fs, staging, true)
    const targetRemoved = yield* removed(fs, target, false)
    const left = !stagingRemoved || !targetRemoved

    if (left) {
      yield* Effect.logWarning('A failed folder setup left files behind', { staging, target })
    }

    return left
  })

export const publishStaging = (fs: FileSystem.FileSystem, staging: string, target: string) =>
  fs.stat(target).pipe(
    Effect.flatMap(({ mode }) => fs.chmod(staging, mode & 0o777)),
    Effect.andThen(fs.rename(staging, target)),
    Effect.mapError(unavailable),
  )
