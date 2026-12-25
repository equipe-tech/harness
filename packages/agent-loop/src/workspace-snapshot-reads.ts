import type { WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { Clock, Effect, Order } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import { lostWorkerError } from './database-protocol.ts'
import type {
  WorkspaceBaseCursor,
  WorkspaceChangesReply,
  WorkspaceSnapshotData,
  WorkspaceSnapshotReply,
  WorkspaceStamps,
  WorkspaceThreadRow,
} from './database-protocol.ts'
import { workspaceBudgetBytes, workspaceBytes } from './projection-budget.ts'

const wholeReadInterval = 60_000

type WorkspaceBase = WorkspaceBaseCursor & {
  readonly bytes: number
  readonly readAt: number
  readonly snapshot: WorkspaceSnapshotData
}

const byUtf8: Order.Order<string> = Order.make((left, right) =>
  Buffer.compare(Buffer.from(left), Buffer.from(right)),
)

const isListedBefore = Order.isLessThan(Order.Struct({ project: byUtf8, id: byUtf8 }))

const insertRow = (rows: Array<WorkspaceThreadRow>, row: WorkspaceThreadRow) => {
  let start = 0
  let end = rows.length

  while (start < end) {
    const middle = (start + end) >>> 1
    const candidate = rows[middle]

    if (candidate && isListedBefore(candidate, row)) {
      start = middle + 1
    } else {
      end = middle
    }
  }

  rows.splice(start, 0, row)
}

const mergeWorkspaceChanges = (
  { snapshot, schema, bytes }: WorkspaceBase,
  { changed, rows: found, starts, checkpoint }: WorkspaceChangesReply,
): Pick<WorkspaceSnapshotReply, 'size'> & { readonly snapshot: WorkspaceSnapshotData } => {
  const affected = new Set(changed)
  const previous = snapshot.rows.filter((row) => affected.has(row.id))
  const rows = snapshot.rows.filter((row) => !affected.has(row.id))

  for (const row of found) {
    insertRow(rows, row)
  }

  const total =
    bytes +
    workspaceBytes({ rows: found, starts }) -
    workspaceBytes({ rows: previous, starts: snapshot.starts })

  return {
    snapshot: { starts, rows, checkpoint },
    size: total <= workspaceBudgetBytes ? { schema, bytes: total } : null,
  }
}

const reusableStamp = (
  { rows }: WorkspaceSnapshotData,
  { stamp, activeStamp }: WorkspaceStamps,
): string | null => (rows.some((row) => row.settledKind === 'Active') ? activeStamp : stamp)

const isEarlier = (checkpoint: WorkspaceCheckpoint, base: WorkspaceBase | undefined) =>
  checkpoint.epoch === base?.checkpoint.epoch && checkpoint.sequence < base.checkpoint.sequence

const recentBase = (base: WorkspaceBase | undefined, now: number) =>
  base && now - base.readAt < wholeReadInterval ? base : undefined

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
      { stamps, size }: Pick<WorkspaceSnapshotReply, 'stamps' | 'size'>,
      readAt: number,
      requested: WorkspaceBase | undefined,
    ) => {
      const { checkpoint } = found
      const stamp = size && reusableStamp(found, stamps)

      const snapshot =
        stamp && stamps.revision && checkpoint ? { ...found, revision: stamps.revision } : found

      retained = stamp ? { stamp, snapshot } : undefined

      publish(requested, size && checkpoint ? { ...size, checkpoint, readAt, snapshot } : undefined)

      return snapshot
    }

    return Effect.gen(function* () {
      const requested = base
      const now = yield* Clock.currentTimeMillis
      const after = recentBase(requested, now)

      const reply = yield* request(
        retained?.stamp ?? null,
        after ? { schema: after.schema, checkpoint: after.checkpoint } : null,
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

        return retain(reply.value, reply, now, requested)
      }

      if (!after) {
        return yield* Effect.fail(lostWorkerError())
      }

      const { snapshot, size } = mergeWorkspaceChanges(after, reply)

      return retain(snapshot, { stamps: reply.stamps, size }, after.readAt, requested)
    })
  }
}
