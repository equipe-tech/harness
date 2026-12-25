import { WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { Clock, Effect, Schema } from 'effect'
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

const wholeReadInterval = 60_000_000_000n

type WorkspaceBase = WorkspaceBaseCursor & {
  readonly bytes: number
  readonly readAt: bigint
  readonly snapshot: WorkspaceSnapshotData
}

const utf8Rank = (unit: number) => {
  if (unit < 0xd8_00) {
    return unit
  }

  return unit < 0xe0_00 ? unit + 0x20_00 : unit - 0x8_00
}

const compareUtf8 = (left: string, right: string) => {
  if (left === right) {
    return 0
  }

  const shared = Math.min(left.length, right.length)
  let index = 0

  while (index < shared && left.charCodeAt(index) === right.charCodeAt(index)) {
    index++
  }

  return index === shared
    ? left.length - right.length
    : utf8Rank(left.charCodeAt(index)) - utf8Rank(right.charCodeAt(index))
}

const compareRows = (left: WorkspaceThreadRow, right: WorkspaceThreadRow) =>
  compareUtf8(left.project, right.project) || compareUtf8(left.id, right.id)

const mergeRows = (
  kept: ReadonlyArray<WorkspaceThreadRow>,
  found: ReadonlyArray<WorkspaceThreadRow>,
) => {
  const rows: Array<WorkspaceThreadRow> = []
  const entering = found.toSorted(compareRows)
  let next = 0

  for (const row of kept) {
    let candidate = entering[next]

    while (candidate && compareRows(candidate, row) < 0) {
      rows.push(candidate)

      candidate = entering[++next]
    }

    rows.push(row)
  }

  return rows.concat(entering.slice(next))
}

const mergeWorkspaceChanges = (
  { snapshot, schema, bytes }: WorkspaceBase,
  { changed, rows: found, starts, checkpoint }: WorkspaceChangesReply,
): Pick<WorkspaceSnapshotReply, 'size'> & { readonly snapshot: WorkspaceSnapshotData } => {
  const affected = new Set(changed)
  const previous = snapshot.rows.filter((row) => affected.has(row.id))

  const rows = mergeRows(
    snapshot.rows.filter((row) => !affected.has(row.id)),
    found,
  )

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

const isOlder = (next: WorkspaceBase, base: WorkspaceBase) =>
  next.readAt < base.readAt ||
  (next.checkpoint.epoch === base.checkpoint.epoch &&
    next.checkpoint.sequence < base.checkpoint.sequence)

type Retained = {
  readonly stamp: string
  readonly readAt: bigint
  readonly snapshot: WorkspaceSnapshotData
}

const isSameCheckpoint = Schema.toEquivalence(Schema.UndefinedOr(WorkspaceCheckpoint))

const repairRetained = (retained: Retained | undefined, base: WorkspaceBase | undefined) => {
  if (!retained || !base || retained.readAt >= base.readAt) {
    return retained
  }

  return isSameCheckpoint(retained.snapshot.checkpoint, base.checkpoint)
    ? { ...retained, readAt: base.readAt, snapshot: base.snapshot }
    : undefined
}

const recentBase = (base: WorkspaceBase | undefined, now: bigint) =>
  base && now - base.readAt < wholeReadInterval ? base : undefined

export const makeWorkspaceSnapshotReads = () => {
  let base: WorkspaceBase | undefined

  const publish = (requested: WorkspaceBase | undefined, next?: WorkspaceBase) => {
    if (base === requested || (next && !(base && isOlder(next, base)))) {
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
    let retained: Retained | undefined

    const retain = (
      found: WorkspaceSnapshotData,
      { stamps, size }: Pick<WorkspaceSnapshotReply, 'stamps' | 'size'>,
      readAt: bigint,
      requested: WorkspaceBase | undefined,
    ) => {
      const { checkpoint } = found
      const stamp = size && reusableStamp(found, stamps)

      const snapshot =
        stamp && stamps.revision && checkpoint ? { ...found, revision: stamps.revision } : found

      retained = stamp ? { stamp, readAt, snapshot } : undefined

      publish(requested, size && checkpoint ? { ...size, checkpoint, readAt, snapshot } : undefined)

      return snapshot
    }

    return Effect.gen(function* () {
      const requested = base
      const now = yield* Clock.monotonicTimeNanos
      const after = recentBase(requested, now)

      retained = repairRetained(retained, requested)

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
