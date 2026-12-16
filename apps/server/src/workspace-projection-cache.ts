import type { WorkspaceSnapshotData } from '@harness/agent-loop/thread-database'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { Workspace, WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { Effect } from 'effect'

import type { MeterSources } from './workspace-meters.ts'
import { projectWorkspaceSnapshot } from './workspace-snapshot.ts'
import { workspaceWeight } from './workspace-weight.ts'

const maxProjections = 2

type Projection = {
  readonly bytes: number
  readonly bySnapshot: WeakMap<WorkspaceSnapshotData, Workspace>
}

type WorkspaceProjectionCache = {
  readonly project: (snapshot: WorkspaceSnapshotData) => Effect.Effect<Workspace, WorkspaceError>
  readonly checkpoint: (workspace: Workspace) => WorkspaceCheckpoint | undefined
}

export const makeWorkspaceProjectionCache = (
  sources: MeterSources,
  resolveActive: Parameters<typeof projectWorkspaceSnapshot<never>>[2],
  maxBytes: number,
): WorkspaceProjectionCache => {
  const settled = new Set<Projection>()
  const checkpoints = new WeakMap<Workspace['threads'], WorkspaceCheckpoint>()
  let retainedBytes = 0

  const lookup = (snapshot: WorkspaceSnapshotData) => {
    for (const entry of settled) {
      const workspace = entry.bySnapshot.get(snapshot)

      if (workspace) {
        settled.delete(entry)

        settled.add(entry)

        return workspace
      }
    }
  }

  const retain = (snapshot: WorkspaceSnapshotData, workspace: Workspace) => {
    const bytes = workspaceWeight(workspace, maxBytes)

    if (bytes > maxBytes) {
      return workspace
    }

    for (const oldest of settled) {
      if (settled.size < maxProjections && retainedBytes + bytes <= maxBytes) {
        break
      }

      settled.delete(oldest)

      retainedBytes -= oldest.bytes
    }

    settled.add({ bytes, bySnapshot: new WeakMap([[snapshot, workspace]]) })

    retainedBytes += bytes

    return workspace
  }

  const project = Effect.fnUntraced(function* (snapshot: WorkspaceSnapshotData) {
    const cached = lookup(snapshot)

    if (cached) {
      return cached
    }

    const { workspace, cacheable } = yield* projectWorkspaceSnapshot(
      sources,
      snapshot,
      resolveActive,
    )

    if (snapshot.checkpoint) {
      checkpoints.set(workspace.threads, snapshot.checkpoint)
    }

    return cacheable ? (lookup(snapshot) ?? retain(snapshot, workspace)) : workspace
  })

  return {
    project,
    checkpoint: (workspace) => checkpoints.get(workspace.threads),
  }
}
