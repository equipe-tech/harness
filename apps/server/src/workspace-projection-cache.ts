import type { WorkspaceSnapshotData } from '@harness/agent-loop/thread-database'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { Workspace, WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { Effect, Equal } from 'effect'

import type { MeterSources } from './workspace-meters.ts'
import { projectWorkspaceSnapshot } from './workspace-snapshot.ts'
import { workspaceWeight } from './workspace-weight.ts'

const maxProjections = 2

type Projection = {
  readonly bytes: number
  source: WeakRef<WorkspaceSnapshotData>
  readonly bySnapshot: WeakMap<WorkspaceSnapshotData, Workspace>
}

const matchProjection = (entry: Projection, snapshot: WorkspaceSnapshotData) => {
  const cached = entry.bySnapshot.get(snapshot)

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

type WorkspaceProjectionCache = {
  readonly project: (snapshot: WorkspaceSnapshotData) => Effect.Effect<Workspace, WorkspaceError>
  readonly isSettled: (workspace: Workspace) => boolean
  readonly checkpoint: (workspace: Workspace) => WorkspaceCheckpoint | undefined
}

export const makeWorkspaceProjectionCache = (
  sources: MeterSources,
  resolveActive: Parameters<typeof projectWorkspaceSnapshot<never>>[2],
  maxBytes: number,
): WorkspaceProjectionCache => {
  const settled = new Set<Projection>()
  const inactive = new WeakSet<Workspace>()
  const checkpoints = new WeakMap<Workspace['threads'], WorkspaceCheckpoint>()
  let retainedBytes = 0

  const lookup = (snapshot: WorkspaceSnapshotData) => {
    for (const entry of settled) {
      const workspace = matchProjection(entry, snapshot)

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

    settled.add({
      bytes,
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

    const { workspace, cacheable } = yield* projectWorkspaceSnapshot(
      sources,
      snapshot,
      resolveActive,
    )

    if (snapshot.checkpoint) {
      checkpoints.set(workspace.threads, snapshot.checkpoint)
    }

    if (!cacheable) {
      return workspace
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
