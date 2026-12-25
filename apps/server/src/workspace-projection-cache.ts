import type { WorkspaceSnapshotData } from '@harness/agent-loop/thread-database'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { Workspace, WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { Effect, Equal } from 'effect'

import type { ExecutionActivity } from './execution-count.ts'
import type { MeterSources } from './workspace-meters.ts'
import { makeRowSummaries } from './workspace-row-summaries.ts'
import { projectWorkspaceSnapshot } from './workspace-snapshot.ts'
import { workspaceWeight } from './workspace-weight.ts'

const maxProjections = 2

type Projection = {
  readonly bytes: number
  readonly activity: number | undefined
  source: WeakRef<WorkspaceSnapshotData>
  readonly bySnapshot: WeakMap<WorkspaceSnapshotData, Workspace>
}

const matchProjection = (entry: Projection, snapshot: WorkspaceSnapshotData, activity?: number) => {
  const cached = entry.bySnapshot.get(snapshot)

  if (entry.activity !== undefined) {
    return entry.activity === activity ? cached : undefined
  }

  if (cached || !snapshot.revision || !snapshot.checkpoint) {
    return cached
  }

  const source = entry.source.deref()

  if (source?.revision !== snapshot.revision || !Equal.equals(source, snapshot)) {
    return
  }

  const workspace = entry.bySnapshot.get(source)

  if (workspace) {
    entry.bySnapshot.set(snapshot, workspace)

    entry.source = new WeakRef(snapshot)
  }

  return workspace
}

const locallyRunning = (
  snapshot: WorkspaceSnapshotData,
  workspace: Workspace,
  activity: ExecutionActivity,
) =>
  snapshot.revision !== undefined &&
  snapshot.checkpoint !== undefined &&
  snapshot.starts.length === 0 &&
  snapshot.rows.every((row, index) => {
    if (row.settledKind !== 'Active') {
      return true
    }

    const thread = workspace.threads[index]

    return thread?.status === 'Running' && activity.running.has(thread.id)
  })

type WorkspaceProjectionCache = {
  readonly project: (snapshot: WorkspaceSnapshotData) => Effect.Effect<Workspace, WorkspaceError>
  readonly isSettled: (workspace: Workspace) => boolean
  readonly checkpoint: (workspace: Workspace) => WorkspaceCheckpoint | undefined
}

export const makeWorkspaceProjectionCache = (
  sources: MeterSources,
  resolveActive: Parameters<typeof projectWorkspaceSnapshot<never>>[2],
  maxBytes: number,
  activity?: ExecutionActivity,
): WorkspaceProjectionCache => {
  const projections = new Set<Projection>()
  const inactive = new WeakSet<Workspace>()
  const summaries = makeRowSummaries(activity)
  const checkpoints = new WeakMap<Workspace['threads'], WorkspaceCheckpoint>()
  let retainedBytes = 0

  const lookup = (snapshot: WorkspaceSnapshotData) => {
    for (const entry of projections) {
      const workspace = matchProjection(entry, snapshot, activity?.revision)

      if (workspace) {
        projections.delete(entry)

        projections.add(entry)

        return workspace
      }
    }
  }

  const retain = (snapshot: WorkspaceSnapshotData, workspace: Workspace, revision?: number) => {
    const bytes = workspaceWeight(workspace, maxBytes)

    if (bytes > maxBytes) {
      return workspace
    }

    for (const oldest of projections) {
      if (projections.size < maxProjections && retainedBytes + bytes <= maxBytes) {
        break
      }

      projections.delete(oldest)

      retainedBytes -= oldest.bytes
    }

    projections.add({
      bytes,
      activity: revision,
      source: new WeakRef(snapshot),
      bySnapshot: new WeakMap([[snapshot, workspace]]),
    })

    retainedBytes += bytes

    return workspace
  }

  const project = Effect.fnUntraced(function* (snapshot: WorkspaceSnapshotData) {
    const cached = lookup(snapshot)

    if (cached) {
      return cached
    }

    const revision = activity?.revision

    const { workspace, cacheable } = yield* projectWorkspaceSnapshot(
      sources,
      snapshot,
      resolveActive,
      summaries,
    )

    if (snapshot.checkpoint) {
      checkpoints.set(workspace.threads, snapshot.checkpoint)
    }

    if (!cacheable) {
      return activity &&
        revision === activity.revision &&
        locallyRunning(snapshot, workspace, activity)
        ? retain(snapshot, workspace, revision)
        : workspace
    }

    inactive.add(workspace)

    return lookup(snapshot) ?? retain(snapshot, workspace)
  })

  return {
    project,
    isSettled: (workspace) => inactive.has(workspace),
    checkpoint: (workspace) => checkpoints.get(workspace.threads),
  }
}
