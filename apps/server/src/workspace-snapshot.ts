import type { WorkspaceSnapshotData } from '@harness/agent-loop/thread-database'
import { projectThreadStatus } from '@harness/agent-loop/thread-status'
import type { ThreadId } from '@harness/contracts/ids'
import { RecordedAt, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type {
  ThreadDetail,
  ThreadSummary,
  Workspace,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import { Effect, Order, Schema } from 'effect'

import type { MeterSources } from './workspace-meters.ts'
import { EventRow } from './workspace-thread-rows.ts'
import { startingSummary, ThreadRow, ThreadStart, toSummary } from './workspace-thread-summary.ts'
import { unavailable } from './workspace-unavailable.ts'

export const decodeLifecycle = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(EventRow)))

export const toEvent = ({ sequence, recordedAt, data }: typeof EventRow.Type): ThreadEvent => ({
  ...data,
  sequence,
  recordedAt,
})

const ProjectedThreadRow = Schema.Struct({
  ...ThreadRow.fields,
  lastActivityAt: RecordedAt,
  settledKind: Schema.Literals(['Done', 'Idle', 'Active']),
  completedSequence: Schema.NullOr(ThreadSequence),
  runStartedAt: RecordedAt,
})

type ProjectedThreadRow = typeof ProjectedThreadRow.Type

export type ActiveThreadTarget = Pick<ProjectedThreadRow, 'id' | 'readSequence'>

export type ActiveThreadActivity = {
  readonly status: ThreadSummary['status']
  readonly runStartedAt: number | null
  readonly lastActivityAt: number | null
  readonly derivedTitle: string | null
}

type EventActivityRow = {
  readonly id: ThreadId
  readonly derivedTitle: string | null
  readonly lastActivityAt: number | null
  readonly lifecycle: string
}

export const resolveActiveRows = <R, E>(
  targets: ReadonlyArray<ActiveThreadTarget>,
  rows: ReadonlyArray<EventActivityRow>,
  findEventActivity: (id: ThreadId) => Effect.Effect<EventActivityRow, E>,
  isLive: (id: ThreadId) => Effect.Effect<boolean | null, never, R>,
  statusOf: (
    target: ActiveThreadTarget,
    history: ReadonlyArray<ThreadEvent>,
    liveBefore: boolean | null,
  ) => Effect.Effect<{ readonly status: Pick<ThreadDetail, 'status' | 'runStartedAt'> }, never, R>,
) => {
  const readSequences = new Map(targets.map((target) => [target.id, target.readSequence]))

  return Effect.forEach(
    rows,
    (row) =>
      Effect.gen(function* () {
        const readSequence = readSequences.get(row.id) ?? 0
        const history = (yield* decodeLifecycle(row.lifecycle)).map(toEvent)
        const saved = projectThreadStatus(history, readSequence, false)

        if (saved.runId === undefined || saved.status === 'Waiting') {
          return [
            row.id,
            {
              status: saved.status,
              runStartedAt: saved.runStartedAt,
              lastActivityAt: row.lastActivityAt,
              derivedTitle: row.derivedTitle,
            },
          ] as const
        }

        const liveBefore = yield* isLive(row.id)
        const current = yield* findEventActivity(row.id)
        const latest = (yield* decodeLifecycle(current.lifecycle)).map(toEvent)
        const { status } = yield* statusOf({ id: row.id, readSequence }, latest, liveBefore)

        return [
          row.id,
          {
            status: status.status,
            runStartedAt: status.runStartedAt,
            lastActivityAt: current.lastActivityAt,
            derivedTitle: current.derivedTitle,
          },
        ] as const
      }).pipe(
        Effect.orElseSucceed(
          () =>
            [
              row.id,
              {
                status: 'Failed' as const,
                runStartedAt: null,
                lastActivityAt: row.lastActivityAt,
                derivedTitle: row.derivedTitle,
              },
            ] as const,
        ),
      ),
    { concurrency: 8 },
  ).pipe(Effect.map((entries) => new Map<ThreadId, ActiveThreadActivity>(entries)))
}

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

const activeSummary = (
  sources: MeterSources,
  row: ProjectedThreadRow,
  activity: ActiveThreadActivity | undefined,
): ThreadSummary =>
  activity === undefined
    ? toSummary(sources, row, { status: 'Failed', runStartedAt: null })
    : toSummary(
        sources,
        {
          ...row,
          title: row.title ?? activity.derivedTitle,
          lastActivityAt: activity.lastActivityAt,
        },
        { status: activity.status, runStartedAt: activity.runStartedAt },
      )

const assembleSummaries = (
  sources: MeterSources,
  rows: ReadonlyArray<ProjectedThreadRow>,
  active: ReadonlyMap<ThreadId, ActiveThreadActivity>,
): Array<ThreadSummary> =>
  rows.map((row) =>
    isSettled(row) ? settledSummary(sources, row) : activeSummary(sources, row, active.get(row.id)),
  )

export const projectWorkspaceSnapshot = Effect.fnUntraced(function* <R>(
  sources: MeterSources,
  snapshot: WorkspaceSnapshotData,
  resolveActive: (
    targets: ReadonlyArray<ActiveThreadTarget>,
  ) => Effect.Effect<ReadonlyMap<ThreadId, ActiveThreadActivity>, WorkspaceError, R>,
): Effect.fn.Return<
  { readonly workspace: Workspace; readonly cacheable: boolean },
  WorkspaceError,
  R
> {
  const rows = yield* decodeProjectedRows(snapshot.rows).pipe(Effect.mapError(unavailable))

  const activeTargets = rows.filter((row) => !isSettled(row))

  const active =
    activeTargets.length === 0
      ? new Map<ThreadId, ActiveThreadActivity>()
      : yield* resolveActive(activeTargets)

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
    cacheable: activeTargets.length === 0 && starts.length === 0,
  }
})
