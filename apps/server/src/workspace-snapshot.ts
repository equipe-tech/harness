import type { WorkspaceSnapshotData } from '@harness/agent-loop/thread-database'
import type { ThreadId } from '@harness/contracts/ids'
import { RecordedAt, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadSummary, Workspace, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Order, Schema } from 'effect'

import type { MeterSources } from './workspace-meters.ts'
import { startingSummary, ThreadRow, ThreadStart, toSummary } from './workspace-thread-summary.ts'
import { unavailable } from './workspace-unavailable.ts'

const ProjectedThreadRow = Schema.Struct({
  ...ThreadRow.fields,
  lastActivityAt: RecordedAt,
  settledKind: Schema.Literals(['Done', 'Idle', 'Active']),
  completedSequence: Schema.NullOr(ThreadSequence),
  runStartedAt: RecordedAt,
})

type ProjectedThreadRow = typeof ProjectedThreadRow.Type

const decodeProjectedRows = Schema.decodeUnknownEffect(Schema.Array(ProjectedThreadRow))

const decodeStarts = Schema.decodeUnknownEffect(Schema.Array(ThreadStart))

const threadOrder = Order.Struct({ project: Order.String, id: Order.String })

const isSettled = (row: ProjectedThreadRow): boolean =>
  row.settledKind === 'Done' || row.settledKind === 'Idle'

const settledSummary = (sources: MeterSources, row: ProjectedThreadRow): ThreadSummary => {
  const status =
    row.settledKind === 'Done' &&
    row.completedSequence !== null &&
    row.completedSequence > row.readSequence
      ? 'Done'
      : 'Idle'

  return toSummary(sources, row, { status, runStartedAt: row.runStartedAt })
}

const assembleSummaries = (
  sources: MeterSources,
  rows: ReadonlyArray<ProjectedThreadRow>,
  active: ReadonlyMap<ThreadId, ThreadSummary>,
): Array<ThreadSummary> => {
  const saved: Array<ThreadSummary> = []

  for (const row of rows) {
    if (isSettled(row)) {
      saved.push(settledSummary(sources, row))
    } else {
      const resolved = active.get(row.id)

      if (resolved !== undefined) {
        saved.push(resolved)
      }
    }
  }

  return saved
}

export const projectWorkspaceSnapshot = Effect.fnUntraced(function* <R>(
  sources: MeterSources,
  snapshot: WorkspaceSnapshotData,
  resolveActive: (
    ids: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<ReadonlyMap<ThreadId, ThreadSummary>, WorkspaceError, R>,
): Effect.fn.Return<
  { readonly workspace: Workspace; readonly cacheable: boolean },
  WorkspaceError,
  R
> {
  const rows = yield* decodeProjectedRows(snapshot.rows).pipe(Effect.mapError(unavailable))

  const activeIds = rows.filter((row) => !isSettled(row)).map((row) => row.id)

  const active =
    activeIds.length === 0 ? new Map<ThreadId, ThreadSummary>() : yield* resolveActive(activeIds)

  const saved = assembleSummaries(sources, rows, active)

  const starts =
    snapshot.starts.length === 0
      ? []
      : (yield* decodeStarts(snapshot.starts).pipe(Effect.mapError(unavailable))).map((start) =>
          startingSummary(sources, start),
        )

  const workspace: Workspace = {
    threads: starts.length === 0 ? saved : [...saved, ...starts].sort(threadOrder),
    preview: false,
  }

  return {
    workspace,
    cacheable: activeIds.length === 0 && starts.length === 0,
  }
})
