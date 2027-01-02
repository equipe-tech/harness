import type { WorkspaceSnapshotData, WorkspaceThreadRow } from '@harness/agent-loop/thread-database'
import { projectThreadStatus, settledThreadStatus } from '@harness/agent-loop/thread-status'
import type { ThreadId } from '@harness/contracts/ids'
import { RecordedAt, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadSummary, Workspace, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Order, Schema } from 'effect'

import type { MeterSources } from './workspace-meters.ts'
import { makeRowSummaries } from './workspace-row-summaries.ts'
import type { ProjectedSummary, StatusEvidence } from './workspace-row-summaries.ts'
import { EventRow } from './workspace-thread-rows.ts'
import type { ActiveEventRow } from './workspace-thread-rows.ts'
import {
  startingSummary,
  ThreadRow,
  ThreadStart,
  toProjectedSummary,
} from './workspace-thread-summary.ts'
import type { SummaryStatus } from './workspace-thread-summary.ts'
import { unavailable } from './workspace-unavailable.ts'

export const decodeLifecycle = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(EventRow)))

export const toEvent = ({ sequence, recordedAt, data }: typeof EventRow.Type): ThreadEvent => ({
  ...data,
  sequence,
  recordedAt,
})

const ProjectedThreadRow = Schema.Struct({
  ...ThreadRow.fields,
  lifecycleSequence: Schema.Natural,
  lastActivityAt: RecordedAt,
  settledKind: Schema.Literals(['Done', 'Idle', 'Active']),
  completedSequence: Schema.NullOr(ThreadSequence),
  runStartedAt: RecordedAt,
})

type ProjectedThreadRow = typeof ProjectedThreadRow.Type

export type ActiveThreadTarget = Pick<ProjectedThreadRow, 'id' | 'readSequence' | 'waits'>

export type ActiveThreadActivity = SummaryStatus &
  Omit<ActiveEventRow, 'id' | 'runEvents' | 'waits'> & { readonly evidence?: StatusEvidence }

const activityOf = (row: ActiveEventRow, status: SummaryStatus, evidence?: StatusEvidence) =>
  [
    row.id,
    {
      ...(evidence && { evidence }),
      status: status.status,
      alert: status.alert,
      heldRoomWait: row.heldRoomWait ?? null,
      ...(status.waitingFor && { waitingFor: status.waitingFor }),
      ...(status.boardWait && { boardWait: status.boardWait }),
      runStartedAt: status.runStartedAt,
      lastActivityAt: row.lastActivityAt,
      derivedTitle: row.derivedTitle,
      lifecycle: row.lifecycle,
      ...(row.position !== undefined && { position: row.position }),
      lifecycleSequence: row.lifecycleSequence,
    },
  ] as const

export const resolveActiveRows = <R, E>(
  targets: ReadonlyArray<ActiveThreadTarget>,
  rows: ReadonlyArray<ActiveEventRow>,
  findEventActivity: (id: ThreadId) => Effect.Effect<ActiveEventRow, E>,
  isLive: (id: ThreadId) => Effect.Effect<boolean, never, R>,
  statusOf: (
    target: ActiveThreadTarget,
    history: ReadonlyArray<ThreadEvent>,
    liveBefore: boolean,
  ) => Effect.Effect<{ readonly status: SummaryStatus }, never, R>,
  continuouslyOwned: (id: ThreadId) => boolean,
) => {
  const readSequences = new Map(targets.map((target) => [target.id, target.readSequence]))

  return Effect.forEach(
    rows,
    (row) =>
      Effect.gen(function* () {
        const readSequence = readSequences.get(row.id) ?? 0
        const history = (yield* decodeLifecycle(row.runEvents)).map(toEvent)
        const target = { id: row.id, readSequence, waits: row.waits ?? null }

        const saved = projectThreadStatus(history, readSequence, false, row.waits)

        if (saved.runId === undefined || saved.status === 'Waiting') {
          return activityOf(row, saved, 'History')
        }

        if (continuouslyOwned(row.id)) {
          return activityOf(row, (yield* statusOf(target, history, true)).status, 'LocalOwner')
        }

        const liveBefore = yield* isLive(row.id)
        const current = yield* findEventActivity(row.id)
        const refreshed = { ...target, waits: current.waits ?? null }

        const latest =
          current.runEvents === row.runEvents
            ? history
            : (yield* decodeLifecycle(current.runEvents)).map(toEvent)

        const evidence = saved.status === 'Running' && latest === history ? 'History' : undefined

        return activityOf(
          current,
          (yield* statusOf(refreshed, latest, liveBefore)).status,
          evidence,
        )
      }).pipe(
        Effect.orElseSucceed(() =>
          activityOf(row, { status: 'Failed', alert: null, runStartedAt: null }),
        ),
      ),
    { concurrency: 8 },
  ).pipe(Effect.map((entries) => new Map<ThreadId, ActiveThreadActivity>(entries)))
}

const decodeProjectedRows = Schema.decodeUnknownEffect(Schema.Array(ProjectedThreadRow))

const decodeStarts = Schema.decodeUnknownEffect(Schema.Array(ThreadStart))

export const threadOrder = Order.Struct({ project: Order.String, id: Order.String })

const isSettled = (row: ProjectedThreadRow): boolean =>
  row.settledKind === 'Done' || row.settledKind === 'Idle'

const settledSummary = (sources: MeterSources, row: ProjectedThreadRow): ThreadSummary => {
  const status = settledThreadStatus(
    row.settledKind === 'Done' ? row.completedSequence : null,
    row.readSequence,
    row.runStartedAt,
    row.waits,
  )

  return toProjectedSummary(sources, row, status)
}

const activeSummary = (
  sources: MeterSources,
  row: ProjectedThreadRow,
  activity: ActiveThreadActivity | undefined,
): ThreadSummary =>
  activity === undefined
    ? toProjectedSummary(sources, row, { status: 'Failed', alert: null, runStartedAt: null })
    : toProjectedSummary(sources, { ...row, ...activity }, activity, activity.derivedTitle)

type ResolveActive = (
  targets: ReadonlyArray<ActiveThreadTarget>,
) => Effect.Effect<ReadonlyMap<ThreadId, ActiveThreadActivity>, WorkspaceError>

const projectRows = Effect.fnUntraced(function* (
  sources: MeterSources,
  saved: ReadonlyArray<WorkspaceThreadRow>,
  resolveActive: ResolveActive,
) {
  const rows = yield* decodeProjectedRows(saved).pipe(Effect.mapError(unavailable))
  const activeTargets = rows.filter((row) => !isSettled(row))

  const active =
    activeTargets.length === 0
      ? new Map<ThreadId, ActiveThreadActivity>()
      : yield* resolveActive(activeTargets)

  return new Map(
    rows.map((row): [string, ProjectedSummary] => {
      const activity = active.get(row.id)

      return [
        row.id,
        isSettled(row)
          ? { summary: settledSummary(sources, row), evidence: 'History' }
          : { summary: activeSummary(sources, row, activity), evidence: activity?.evidence },
      ]
    }),
  )
})

export const projectWorkspaceSnapshot = Effect.fnUntraced(function* (
  sources: MeterSources,
  snapshot: WorkspaceSnapshotData,
  resolveActive: ResolveActive,
  summarize: ReturnType<typeof makeRowSummaries> = makeRowSummaries(),
): Effect.fn.Return<
  { readonly workspace: Workspace; readonly cacheable: boolean },
  WorkspaceError
> {
  const saved = yield* summarize(snapshot.rows, (rows) => projectRows(sources, rows, resolveActive))

  const starts = (yield* decodeStarts(snapshot.starts).pipe(Effect.mapError(unavailable))).map(
    (start) => startingSummary(sources, start),
  )

  const workspace: Workspace = {
    threads: starts.length === 0 ? saved : [...saved, ...starts].sort(threadOrder),
    preview: false,
  }

  return {
    workspace,
    cacheable: starts.length === 0 && snapshot.rows.every((row) => row.settledKind !== 'Active'),
  }
})
