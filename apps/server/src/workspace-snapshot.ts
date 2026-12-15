import type { WorkspaceSnapshotData, WorkspaceThreadRow } from '@harness/agent-loop/thread-database'
import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary, Workspace, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Order, Schema } from 'effect'

import type { MeterSources } from './workspace-meters.ts'
import { startingSummary, ThreadStart, toSummary } from './workspace-thread-summary.ts'
import { unavailable } from './workspace-unavailable.ts'

const decodeStarts = Schema.decodeUnknownEffect(Schema.Array(ThreadStart))

const threadOrder = Order.Struct({ project: Order.String, id: Order.String })

const isNonEmpty = (value: string): boolean => value.length > 0

const isNatural = (value: number): boolean => Number.isInteger(value) && value >= 0

const isOptionalNatural = (value: number | null): boolean => value === null || isNatural(value)

const hasRequiredStrings = (row: WorkspaceThreadRow): boolean =>
  isNonEmpty(row.id) &&
  isNonEmpty(row.cwd) &&
  isNonEmpty(row.project) &&
  isNonEmpty(row.model) &&
  isNonEmpty(row.thinking)

const hasValidOptionals = (row: WorkspaceThreadRow): boolean =>
  (row.projectName === null || isNonEmpty(row.projectName)) &&
  (row.coordinator === null || isNonEmpty(row.coordinator)) &&
  isNatural(row.readSequence) &&
  isOptionalNatural(row.archivedAt) &&
  isOptionalNatural(row.pinnedAt) &&
  isOptionalNatural(row.lastActivityAt) &&
  isOptionalNatural(row.runStartedAt)

const isValidThreadRow = (row: WorkspaceThreadRow): boolean =>
  hasRequiredStrings(row) && hasValidOptionals(row)

const isSettled = (row: WorkspaceThreadRow): boolean =>
  row.settledKind === 'Done' || row.settledKind === 'Idle'

const settledSummary = (sources: MeterSources, row: WorkspaceThreadRow): ThreadSummary => {
  const status =
    row.settledKind === 'Done' &&
    row.completedSequence !== null &&
    row.completedSequence > row.readSequence
      ? 'Done'
      : 'Idle'

  return toSummary(
    sources,
    {
      id: ThreadId.make(row.id),
      cwd: row.cwd,
      project: row.project,
      projectName: row.projectName,
      model: row.model,
      thinking: row.thinking,
      title: row.title,
      readSequence: row.readSequence,
      coordinator: row.coordinator === null ? null : ThreadId.make(row.coordinator),
      archivedAt: row.archivedAt,
      pinnedAt: row.pinnedAt,
      lastActivityAt: row.lastActivityAt,
    },
    { status, runStartedAt: row.runStartedAt },
  )
}

const collectActiveIds = (rows: ReadonlyArray<WorkspaceThreadRow>): Array<ThreadId> | null => {
  const activeIds: Array<ThreadId> = []

  for (const row of rows) {
    if (!isValidThreadRow(row)) {
      return null
    }

    if (!isSettled(row)) {
      activeIds.push(ThreadId.make(row.id))
    }
  }

  return activeIds
}

const assembleSummaries = (
  sources: MeterSources,
  rows: ReadonlyArray<WorkspaceThreadRow>,
  active: ReadonlyMap<ThreadId, ThreadSummary>,
): Array<ThreadSummary> => {
  const saved: Array<ThreadSummary> = []

  for (const row of rows) {
    if (isSettled(row)) {
      saved.push(settledSummary(sources, row))
    } else {
      const resolved = active.get(ThreadId.make(row.id))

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
  const activeIds = collectActiveIds(snapshot.rows)

  if (activeIds === null) {
    return yield* unavailable()
  }

  const active =
    activeIds.length === 0 ? new Map<ThreadId, ThreadSummary>() : yield* resolveActive(activeIds)

  const saved = assembleSummaries(sources, snapshot.rows, active)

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
