import type { WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { Effect } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import { lostWorkerError } from './database-protocol.ts'
import type {
  WorkspaceBaseCursor,
  WorkspaceChangesReply,
  WorkspaceSnapshotData,
  WorkspaceSnapshotReply,
  WorkspaceStamps,
} from './database-protocol.ts'
import { workspaceBudgetBytes, workspaceBytes } from './projection-budget.ts'

type WorkspaceBase = WorkspaceBaseCursor & {
  readonly bytes: number
  readonly snapshot: WorkspaceSnapshotData
}

const mergeWorkspaceChanges = (
  { snapshot, schema, threads, bytes }: WorkspaceBase,
  { changed, rows: found, starts, checkpoint }: WorkspaceChangesReply,
): (Pick<WorkspaceSnapshotReply, 'size'> & { readonly snapshot: WorkspaceSnapshotData }) | null => {
  const affected = new Set(changed)
  const current = new Map(found.map((row) => [row.id, row]))
  const previous = snapshot.rows.filter((row) => affected.has(row.id))

  if (
    previous.length !== current.size ||
    previous.some(({ id, project }) => current.get(id)?.project !== project)
  ) {
    return null
  }

  const total =
    bytes +
    workspaceBytes({ rows: found, starts }) -
    workspaceBytes({ rows: previous, starts: snapshot.starts })

  return {
    snapshot: {
      starts,
      rows: snapshot.rows.map((row) => current.get(row.id) ?? row),
      checkpoint,
    },
    size: total <= workspaceBudgetBytes ? { schema, threads, bytes: total } : null,
  }
}

const reusableStamp = (
  { rows }: WorkspaceSnapshotData,
  { stamp, activeStamp }: WorkspaceStamps,
): string | null => (rows.some((row) => row.settledKind === 'Active') ? activeStamp : stamp)

const isEarlier = (checkpoint: WorkspaceCheckpoint, base: WorkspaceBase | undefined) =>
  checkpoint.epoch === base?.checkpoint.epoch && checkpoint.sequence < base.checkpoint.sequence

export const makeWorkspaceSnapshotReads = () => {
  let base: WorkspaceBase | undefined

  const publish = (requested: WorkspaceBase | undefined, next?: WorkspaceBase) => {
    if (base === requested || (next && !isEarlier(next.checkpoint, base))) {
      base = next
    }
  }

  return (
    request: (
      stamp: string | null,
      after: WorkspaceBaseCursor | null,
    ) => Effect.Effect<
      { readonly _tag: 'Unchanged' } | WorkspaceSnapshotReply | WorkspaceChangesReply,
      SqlError
    >,
  ) => {
    let retained: { readonly stamp: string; readonly snapshot: WorkspaceSnapshotData } | undefined

    const retain = (
      found: WorkspaceSnapshotData,
      stamps: WorkspaceStamps,
      size: WorkspaceSnapshotReply['size'],
      requested: WorkspaceBase | undefined,
    ) => {
      const { checkpoint } = found
      const stamp = size && reusableStamp(found, stamps)

      const snapshot =
        stamp && stamps.revision && checkpoint ? { ...found, revision: stamps.revision } : found

      retained = stamp ? { stamp, snapshot } : undefined

      publish(requested, size && checkpoint ? { ...size, checkpoint, snapshot } : undefined)

      return snapshot
    }

    const read = (
      after: WorkspaceBase | undefined,
    ): Effect.Effect<WorkspaceSnapshotData | null, SqlError> =>
      Effect.gen(function* () {
        const requested = base

        const reply = yield* request(
          retained?.stamp ?? null,
          after
            ? { schema: after.schema, threads: after.threads, checkpoint: after.checkpoint }
            : null,
        )

        if (reply._tag === 'Unchanged') {
          return retained ? retained.snapshot : yield* Effect.fail(lostWorkerError())
        }

        if (reply._tag === 'WorkspaceSnapshot') {
          if (reply.value === null) {
            retained = undefined

            publish(requested)

            return null
          }

          return retain(reply.value, reply.stamps, reply.size, requested)
        }

        const merged = after && mergeWorkspaceChanges(after, reply)

        if (!merged) {
          return yield* read(undefined)
        }

        return retain(merged.snapshot, reply.stamps, merged.size, requested)
      })

    return Effect.suspend(() => read(base))
  }
}
