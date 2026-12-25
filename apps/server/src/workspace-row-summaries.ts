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

  return Effect.fnUntraced(function* <E, R>(
    rows: ReadonlyArray<WorkspaceThreadRow>,
    project: (
      rows: ReadonlyArray<WorkspaceThreadRow>,
    ) => Effect.Effect<ReadonlyMap<string, ProjectedSummary>, E, R>,
  ) {
    const ownership = activity?.revision

    const isCurrent = (row: WorkspaceThreadRow) => {
      const entry = known.get(row)

      return entry?.evidence === 'History' || (entry && entry.ownership === ownership)
    }

    const projected = yield* project(rows.filter((row) => !isCurrent(row)))

    return rows.flatMap((row) => {
      const found = projected.get(row.id)

      if (found?.evidence) {
        known.set(row, { ...found, ownership })
      }

      return found?.summary ?? known.get(row)?.summary ?? []
    })
  })
}
