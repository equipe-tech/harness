import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import { threadSummaryTitle } from '@harness/contracts/workspace-sync'
import type { WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { classifySqliteError, ConnectionError, SqlError } from 'effect/sql/SqlError'

import type { CellCommit, CellEnd } from './cell-commit.ts'
import type { CellValues } from './cell-values.ts'
import type { RetainedOutput } from './retained-output.ts'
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

export type StagedWrite = {
  readonly after: number
  readonly revision: number
  readonly schema: number
  readonly recorded: number | ReadonlyArray<number>
  readonly outputs?: ReadonlyArray<{ readonly index: number; readonly output: RetainedOutput }>
  readonly cells?: ReadonlyArray<{
    readonly index: number
    readonly cell: NonNullable<AppendInput['cell']>
  }>
  readonly checkValues?: true
  readonly conditionalFrom?: number
}

export type AppendInput = {
  readonly ifActive?: RunId
  readonly staged?: StagedWrite
  readonly threadId: ThreadId
  readonly events: ReadonlyArray<ThreadEventData>
  readonly lastOutput?: RetainedOutput | undefined
  readonly cell?: { readonly _tag: 'Snapshot' } | typeof CellCommit.Type
}

export type AppendWrite = AppendInput & { readonly recordedAt: number }

export const residentCharacters = 8192

export type AppendResult =
  | {
      readonly _tag: 'Committed'
      readonly receipts: ReadonlyArray<AppendReceipt>
      readonly staged?: never
      readonly additions?:
        | ReadonlyArray<{ readonly event: ThreadEventData; readonly characters: number }>
        | undefined
    }
  | {
      readonly _tag: 'Committed'
      readonly receipts: ReadonlyArray<number>
      readonly additions?: never
      readonly staged: {
        readonly after: number
        readonly moved: boolean
        readonly emptyValues: boolean
        readonly changes: ReadonlyArray<{ readonly index: number; readonly cell: CellReceipt }>
      }
    }
  | { readonly _tag: 'Rejected'; readonly error: SerializedSqlError }

export type WorkspaceStartRow = {
  readonly id: string
  readonly request: string
  readonly startedAt: number
  readonly failure: string | null
  readonly revision: number
  readonly projectName: string | null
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
  readonly archivedAt: number | null
  readonly pinnedAt: number | null
  readonly lastActivityAt: number | null
  readonly settledKind: string
  readonly completedSequence: number | null
  readonly runStartedAt: number | null
}

export const workspaceListRow = (row: WorkspaceThreadRow): WorkspaceThreadRow =>
  typeof row.title === 'string' ? { ...row, title: threadSummaryTitle(row.title) } : row

export type WorkspaceSnapshotData = {
  readonly revision?: string
  readonly checkpoint?: WorkspaceCheckpoint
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

export type ThreadAdmissionRead = {
  readonly threadId: ThreadId
  readonly sources: string
  readonly schema: number
  readonly receipt?: string | undefined
  readonly after?: number | undefined
  readonly titles?: boolean | undefined
  readonly quota?: boolean | undefined
}

export type SavedThreadRow = {
  readonly cwd: string
  readonly systemPrompt: string
  readonly model: string
  readonly thinking: string
  readonly speed: string
  readonly account: string | null
  readonly coordinator: string | null
  readonly project: string | null
  readonly archivedAt: number | null
}

export type ThreadAdmissionRows = {
  readonly thread: SavedThreadRow | undefined
  readonly receipt: ReadonlyArray<SavedRow>
  readonly tail: ReadonlyArray<SavedRow> | undefined
  readonly untitledFrom: number | null | undefined
  readonly scheduled: boolean
}

export type ThreadAdmissionResult =
  | { readonly _tag: 'Admitted'; readonly rows: ThreadAdmissionRows }
  | { readonly _tag: 'Stale' }
  | { readonly _tag: 'Rejected'; readonly error: SerializedSqlError }

export type WorkerRequest =
  | {
      readonly _tag: 'ThreadAdmission'
      readonly id: number
      readonly group: ReadonlyArray<ThreadAdmissionRead>
    }
  | { readonly _tag: 'Close'; readonly id: number }
  | { readonly _tag: 'Lookups'; readonly id: number; readonly group: ReadonlyArray<Lookup> }
  | {
      readonly _tag: 'Query'
      readonly id: number
      readonly text: string | number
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
      readonly id: number
    }

export type WorkerInbound =
  | WorkerInit
  | WorkerRequest
  | { readonly _tag: 'Monitor'; readonly enabled: boolean }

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
  | {
      readonly _tag: 'ThreadAdmission'
      readonly id: number
      readonly value: ReadonlyArray<ThreadAdmissionResult>
    }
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
  | {
      readonly id: number
      readonly _tag: 'WorkspaceSnapshot'
      readonly stamp: string | null
      readonly value: WorkspaceSnapshotData | null
    }

export type WorkerResponse =
  | WorkerSuccess
  | { readonly id: number; readonly _tag: 'Error'; readonly error: SerializedSqlError }

const readStringField = (cause: unknown, key: string): string | undefined => {
  if (typeof cause !== 'object' || cause === null || !(key in cause)) {
    return undefined
  }

  const value: unknown = Object.getOwnPropertyDescriptor(cause, key)?.value

  return typeof value === 'string' ? value : undefined
}

const readNumberField = (cause: unknown, key: string): number | undefined => {
  if (typeof cause !== 'object' || cause === null || !(key in cause)) {
    return undefined
  }

  const value: unknown = Object.getOwnPropertyDescriptor(cause, key)?.value

  return typeof value === 'number' ? value : undefined
}

export const serializeSqlError = (
  cause: unknown,
  operation: 'connect' | 'execute',
): SerializedSqlError => ({
  code: readStringField(cause, 'code'),
  errno: readNumberField(cause, 'errno'),
  message: readStringField(cause, 'message') ?? String(cause),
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
