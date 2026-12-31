import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import { threadSummaryTitle } from '@harness/contracts/workspace-sync'
import type { WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { Predicate } from 'effect'
import { classifySqliteError, ConnectionError, SqlError } from 'effect/sql/SqlError'

import type { CellCommit, CellEnd } from './cell-commit.ts'
import type { CellValues } from './cell-values.ts'
import type { CoordinationGuard } from './coordination-append.ts'
import type { RetainedOutput } from './retained-output.ts'
import type { RoomDeliveryGuard } from './room-deliveries.ts'
import type { RoomGuard } from './room-posts.ts'
import type { SavedRow } from './saved-thread-history.ts'

export type CellReceipt =
  | { readonly _tag: 'Started'; readonly snapshot: CellValues }
  | { readonly _tag: 'Ended'; readonly event: CellEnd }

export type TaskProgressRow = {
  readonly threadId: ThreadId
  readonly sequence: typeof ThreadSequence.Type
}

export type AppendReceipt = {
  readonly sequence: typeof ThreadSequence.Type
  readonly recordedAt: number
  readonly cell?: CellReceipt
}

export type AppendGuard =
  | CoordinationGuard
  | { readonly room: RoomGuard | RoomDeliveryGuard }
  | { readonly threadId: ThreadId; readonly roomWatch: number }
  | { readonly threadId: ThreadId; readonly waits: ReadonlyArray<number> }
  | {
      readonly threadId: ThreadId
      readonly after: number
      readonly tags: ReadonlyArray<ThreadEventData['_tag']>
    }

export type AppendInput = {
  readonly threadId: ThreadId
  readonly unless?: AppendGuard | undefined
  readonly events: ReadonlyArray<ThreadEventData>
  readonly lastOutput?: RetainedOutput | undefined
  readonly cell?: { readonly _tag: 'Snapshot' } | typeof CellCommit.Type
}

export type AppendWrite = AppendInput & {
  readonly recordedAt: number
  readonly returnRows?: boolean
}

export type CommittedRow = {
  readonly characters: number
  readonly output_zstd?: Uint8Array | null
}

export type AppendSettlement =
  | {
      readonly _tag: 'Committed'
      readonly receipts: ReadonlyArray<AppendReceipt>
      readonly rows?: ReadonlyArray<SavedRow>
      readonly committed?: ReadonlyArray<CommittedRow>
    }
  | { readonly _tag: 'Superseded' }

export type AppendResult =
  | AppendSettlement
  | { readonly _tag: 'Rejected'; readonly error: SerializedSqlError }

export type WorkspaceStartRow = {
  readonly id: string
  readonly request: string
  readonly startedAt: number
  readonly failure: string | null
  readonly revision: number
  readonly projectName: string | null
  readonly threadGroup: string | null
}

export type WorkspaceThreadRow = {
  readonly id: string
  readonly cwd: string
  readonly project: string
  readonly projectName: string | null
  readonly model: string
  readonly thinking: string
  readonly title: string | null
  readonly readSequence: number
  readonly coordinator: string | null
  readonly sideAccess?: string | null
  readonly sideFinishedAt?: number | null
  readonly archivedAt: number | null
  readonly pinnedAt: number | null
  readonly threadGroup?: string | null
  readonly lifecycle: string | null
  readonly position?: number | null
  readonly lifecycleSequence: number
  readonly lastActivityAt: number | null
  readonly settledKind: string
  readonly completedSequence: number | null
  readonly runStartedAt: number | null
  readonly waits?: string | null
}

export const workspaceListRow = (row: WorkspaceThreadRow): WorkspaceThreadRow =>
  typeof row.title === 'string' ? { ...row, title: threadSummaryTitle(row.title) } : row

export type WorkspaceSnapshotData = {
  readonly revision?: string
  readonly checkpoint?: WorkspaceCheckpoint
  readonly starts: ReadonlyArray<WorkspaceStartRow>
  readonly rows: ReadonlyArray<WorkspaceThreadRow>
}

export type WorkspaceBaseCursor = {
  readonly schema: number
  readonly checkpoint: WorkspaceCheckpoint
}

export type WorkspaceStamps = {
  readonly stamp: string | null
  readonly activeStamp: string | null
  readonly revision?: string | undefined
}

export type WorkspaceSnapshotReply = {
  readonly _tag: 'WorkspaceSnapshot'
  readonly stamps: WorkspaceStamps
  readonly value: WorkspaceSnapshotData | null
  readonly size: { readonly schema: number; readonly bytes: number } | null
}

export type WorkspaceChangesReply = {
  readonly _tag: 'WorkspaceChanges'
  readonly stamps: WorkspaceStamps
  readonly checkpoint: WorkspaceCheckpoint
  readonly changed: ReadonlyArray<string>
  readonly starts: ReadonlyArray<WorkspaceStartRow>
  readonly rows: ReadonlyArray<WorkspaceThreadRow>
}

export type WorkerInit = {
  readonly _tag: 'Init'
  readonly filename: string
  readonly readonly: boolean
}

export type Lookup = {
  readonly text: string
  readonly params: ReadonlyArray<unknown>
  readonly safeIntegers: boolean
}

export type LookupResult =
  | { readonly _tag: 'Rows'; readonly value: ReadonlyArray<object> }
  | { readonly _tag: 'Rejected'; readonly error: SerializedSqlError }

export type WorkerRequest =
  | { readonly _tag: 'Close'; readonly id: number }
  | { readonly _tag: 'Lookups'; readonly id: number; readonly group: ReadonlyArray<Lookup> }
  | {
      readonly _tag: 'Query'
      readonly id: number
      readonly text: string
      readonly params: ReadonlyArray<unknown>
      readonly safeIntegers: boolean
    }
  | {
      readonly _tag: 'Values'
      readonly id: number
      readonly text: string
      readonly params: ReadonlyArray<unknown>
      readonly safeIntegers: boolean
    }
  | {
      readonly _tag: 'TaskProgress'
      readonly stamp: string | null
      readonly id: number
      readonly threads: ReadonlyArray<ThreadId> | null
    }
  | {
      readonly _tag: 'Append'
      readonly id: number
      readonly group: ReadonlyArray<AppendWrite>
    }
  | {
      readonly _tag: 'WorkspaceSnapshot'
      readonly stamp: string | null
      readonly after: WorkspaceBaseCursor | null
      readonly id: number
    }

export type WorkerInbound =
  | WorkerInit
  | WorkerRequest
  | {
      readonly _tag: 'Monitor'
      readonly enabled: boolean
      readonly intervalMs?: number | undefined
    }

export const projectionIntervalMs = 5000

export type ProjectionNotice = {
  readonly _tag: 'ProjectionChanged'
  readonly workspace: boolean
  readonly tasks: boolean
}

export type SerializedSqlError = {
  readonly code?: string | undefined
  readonly errno?: number | undefined
  readonly message: string
  readonly operation: 'connect' | 'execute'
}

export type WorkerSuccess =
  | { readonly _tag: 'Closed'; readonly id: number }
  | { readonly _tag: 'Lookups'; readonly id: number; readonly value: ReadonlyArray<LookupResult> }
  | { readonly _tag: 'Unchanged'; readonly id: number }
  | { readonly id: number; readonly _tag: 'Query'; readonly value: ReadonlyArray<object> }
  | {
      readonly id: number
      readonly _tag: 'Values'
      readonly value: ReadonlyArray<ReadonlyArray<unknown>>
    }
  | {
      readonly id: number
      readonly _tag: 'TaskProgress'
      readonly stamp: string | null
      readonly value: ReadonlyArray<TaskProgressRow> | null
    }
  | {
      readonly id: number
      readonly _tag: 'Append'
      readonly value: ReadonlyArray<AppendResult>
    }
  | (WorkspaceSnapshotReply & { readonly id: number })
  | (WorkspaceChangesReply & { readonly id: number })

export type WorkerResponse =
  | WorkerSuccess
  | { readonly id: number; readonly _tag: 'Error'; readonly error: SerializedSqlError }

const readField = <A>(cause: unknown, key: string, guard: Predicate.Refinement<unknown, A>) => {
  if (typeof cause !== 'object' || cause === null || !(key in cause)) {
    return undefined
  }

  const value: unknown = Object.getOwnPropertyDescriptor(cause, key)?.value

  return guard(value) ? value : undefined
}

export const serializeSqlError = (
  cause: unknown,
  operation: 'connect' | 'execute',
): SerializedSqlError => ({
  code: readField(cause, 'code', Predicate.isString),
  errno: readField(cause, 'errno', Predicate.isNumber),
  message: readField(cause, 'message', Predicate.isString) ?? String(cause),
  operation,
})

export const deserializeSqlError = (error: SerializedSqlError): SqlError =>
  new SqlError({
    reason: classifySqliteError(error, {
      message:
        error.operation === 'connect' ? 'Failed to open database' : 'Failed to execute statement',
      operation: error.operation,
    }),
  })

export const lostWorkerError = () =>
  new SqlError({
    reason: new ConnectionError({ cause: 'Database worker unavailable', operation: 'execute' }),
  })
