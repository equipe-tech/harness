import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { WorkspaceError } from './workspace-error.ts'

export const defaultWorkerLimit = 16

export const WorkerLimit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 }))

export const workerLimitRpcs = [
  Rpc.make('GetWorkerLimit', { success: WorkerLimit, error: WorkspaceError }),
  Rpc.make('SetWorkerLimit', {
    payload: { limit: WorkerLimit },
    success: WorkerLimit,
    error: WorkspaceError,
  }),
] as const
