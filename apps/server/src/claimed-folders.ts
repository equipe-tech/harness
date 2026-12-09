import { dirname } from 'node:path'

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import type { FileSystem } from 'effect'

import { unavailable } from './workspace-unavailable.ts'

export const claimFolder = (fs: FileSystem.FileSystem, target: string) =>
  fs.makeDirectory(dirname(target), { recursive: true }).pipe(
    Effect.andThen(fs.makeDirectory(target)),
    Effect.mapError((error) =>
      error.reason._tag === 'AlreadyExists'
        ? new WorkspaceError({ reason: 'InvalidInput' })
        : unavailable(),
    ),
  )

export const releaseFolder = (fs: FileSystem.FileSystem, target: string) =>
  fs.remove(target, { recursive: true }).pipe(Effect.ignore)
