import type { WorkspaceThreadRow } from '@harness/agent-loop/thread-database'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'

import type { ExecutionActivity } from './execution-count.ts'

export type StatusEvidence = 'History' | 'LocalOwner'

export type ProjectedSummary = {
  readonly summary: ThreadSummary
  readonly evidence: StatusEvidence | undefined
}

export const makeRowSummaries = (activity?: ExecutionActivity) => {
  const known = new WeakMap<
    WorkspaceThreadRow,
    ProjectedSummary & { readonly ownership: number | undefined }
  >()

  const isCurrent = (row: WorkspaceThreadRow) => {
    const entry = known.get(row)

    return entry?.evidence === 'History' || (entry && entry.ownership === activity?.revision)
  }

  return Effect.fnUntraced(function* <E, R>(
    rows: ReadonlyArray<WorkspaceThreadRow>,
    project: (
      rows: ReadonlyArray<WorkspaceThreadRow>,
    ) => Effect.Effect<ReadonlyMap<string, ProjectedSummary>, E, R>,
  ) {
    const collect = Effect.fnUntraced(function* (stale: ReadonlyArray<WorkspaceThreadRow>) {
      const ownership = activity?.revision
      const projected = yield* project(stale)

      for (const row of stale) {
        const found = projected.get(row.id)

        if (found?.evidence) {
          known.set(row, { ...found, ownership })
        }
      }

      return projected
    })

    const first = yield* collect(rows.filter((row) => !isCurrent(row)))

    const expired = rows.filter(
      (row) => (first.get(row.id) ?? known.get(row))?.evidence === 'LocalOwner' && !isCurrent(row),
    )

    const second = expired.length === 0 ? first : yield* collect(expired)

    return rows.flatMap(
      (row) => (second.get(row.id) ?? first.get(row.id) ?? known.get(row))?.summary ?? [],
    )
  })
}
