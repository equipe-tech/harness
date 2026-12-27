import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { WorkspaceError } from './workspace-error.ts'

export const defaultWorkerLimit = 64

export const maxWorkerLimit = 124

export const WorkerLimit = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: maxWorkerLimit }),
)

export const workerLimitRpcs = [
  Rpc.make('GetWorkerLimit', { success: WorkerLimit, error: WorkspaceError }),
  Rpc.make('SetWorkerLimit', {
    payload: { limit: WorkerLimit },
    success: WorkerLimit,
    error: WorkspaceError,
  }),
] as const
