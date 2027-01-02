import { Effect, Schema, TextDiff } from 'effect'
import { Digest } from 'effect/crypto'

import { GroupLook, ThreadGroup } from './coordination.ts'
import { ThreadId } from './ids.ts'
import { ProviderName } from './provider-account.ts'
import { RoomChannel } from './room.ts'
import { SideChat } from './side-chat.ts'
import { TeamLimitPause } from './team-limit.ts'
import { RecordedAt, RunFailure, ThreadSequence } from './thread-event.ts'
import { ThreadLifecycle } from './thread-lifecycle.ts'
import { threadTitleLimit } from './thread-organization.ts'

export const threadSummaryTitle = (title: string | null) =>
  title?.trim().split('\n', 1)[0]?.slice(0, threadTitleLimit) || 'Untitled thread'

const ThreadStatus = Schema.Literals(['Running', 'Waiting', 'Failed', 'Done', 'Idle'])

export const ThreadFailure = Schema.Struct({
  ...RunFailure.fields,
  reason: Schema.Union([
    RunFailure.fields.reason,
    Schema.Literals(['RunInterrupted', 'RunActivityUnavailable']),
  ]),
})

const ThreadAlert = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('Done'), sequence: ThreadSequence }),
  Schema.Struct({
    kind: Schema.Literal('Waiting'),
    sequence: ThreadSequence,
    count: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  Schema.Struct({
    kind: Schema.Literal('Failed'),
    sequence: ThreadSequence,
    reason: ThreadFailure.fields.reason,
    paused: Schema.Boolean,
    teamLimit: Schema.optionalKey(TeamLimitPause),
  }),
])

export const ThreadSummary = Schema.Struct({
  id: ThreadId,
  starting: Schema.optionalKey(Schema.Literal(true)),
  project: Schema.NonEmptyString,
  projectName: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  provider: ProviderName,
  status: ThreadStatus,
  waitingFor: Schema.optionalKey(Schema.NonEmptyArray(Schema.NonEmptyString)),
  listening: Schema.optionalKey(Schema.Literal(true)),
  boardWait: Schema.optionalKey(Schema.NonEmptyString),
  alert: Schema.optionalKey(Schema.NullOr(ThreadAlert)),
  unseenFailure: Schema.optionalKey(Schema.Boolean),
  lastActivityAt: RecordedAt,
  runStartedAt: Schema.optionalKey(RecordedAt),
  coordinator: Schema.optionalKey(ThreadId),
  sideChat: Schema.optionalKey(SideChat),
  archivedAt: Schema.optionalKey(Schema.Natural),
  pinnedAt: Schema.optionalKey(Schema.Natural),
  position: Schema.optionalKey(Schema.Finite),
  group: Schema.optionalKey(ThreadGroup),
  lifecycle: Schema.optionalKey(ThreadLifecycle),
  lifecycleSequence: Schema.optionalKey(Schema.Natural),
})

export type ThreadSummary = typeof ThreadSummary.Type

export const Workspace = Schema.Struct({
  threads: Schema.Array(ThreadSummary),
  preview: Schema.Boolean,
  archiveRevision: Schema.optionalKey(Schema.Natural),
  rooms: Schema.optionalKey(Schema.Array(RoomChannel)),
})

export type Workspace = typeof Workspace.Type

export const WorkspaceCheckpoint = Schema.Struct({
  epoch: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)),
  sequence: Schema.Natural,
})

export type WorkspaceCheckpoint = typeof WorkspaceCheckpoint.Type

export const workspaceResumeHeader = 'x-harness-workspace-resume'

export const WorkspaceCursor = Schema.Struct({
  checkpoint: Schema.optionalKey(WorkspaceCheckpoint),
  epoch: Schema.NonEmptyString.check(Schema.isTrimmed()),
  sequence: Schema.Natural,
  fingerprint: Schema.NonEmptyString.check(Schema.isTrimmed()),
})

export type WorkspaceCursor = typeof WorkspaceCursor.Type

const proof = Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)))

const WorkspaceSync = Schema.TaggedUnion({
  Snapshot: { cursor: WorkspaceCursor },
  Delta: {
    proof,
    from: WorkspaceCursor,
    cursor: WorkspaceCursor,
    removals: Schema.Array(ThreadId),
    indices: Schema.Array(Schema.Natural),
  },
  Synchronized: { cursor: WorkspaceCursor, proof },
})

export const WireWorkspace = Schema.Struct({
  ...Workspace.fields,
  sync: Schema.optionalKey(WorkspaceSync),
})

export type WireWorkspace = typeof WireWorkspace.Type

export interface WorkspaceState {
  readonly workspace: Workspace
  readonly cursor: WorkspaceCursor | undefined
}

const sameCursor = Schema.toEquivalence(WorkspaceCursor)
const sameThread = Schema.toEquivalence(ThreadSummary)
const diffThreads = TextDiff.diffWith(sameThread)

const follows = (from: WorkspaceCursor, cursor: WorkspaceCursor) =>
  from.epoch === cursor.epoch && cursor.sequence === from.sequence + 1

const maxChanges = 64

export const fitsDeltaBudget = (upserts: number, removals: number, total: number) =>
  upserts + removals <= maxChanges && upserts * 2 <= total && removals <= total

export const threadDelta = (before: Workspace['threads'], after: Workspace['threads']) => {
  if (Math.abs(before.length - after.length) > maxChanges) {
    return
  }

  const removed = new Set<ThreadId>()
  const threads: Array<ThreadSummary> = []
  const indices: Array<number> = []
  let index = 0

  for (const edit of diffThreads(before, after, { maxEdits: maxChanges })) {
    switch (edit._tag) {
      case 'Equal':
        index += edit.items.length

        break
      case 'Delete':
        for (const thread of edit.items) {
          removed.add(thread.id)
        }

        break
      case 'Insert':
        for (const thread of edit.items) {
          indices.push(index++)

          threads.push(thread)
        }

        break
    }
  }

  for (const thread of threads) {
    removed.delete(thread.id)
  }

  if (!fitsDeltaBudget(threads.length, removed.size, after.length)) {
    return
  }

  return { threads, indices, removals: [...removed] }
}

const insertThreads = (
  retained: MapIterator<ThreadSummary>,
  upserts: Workspace['threads'],
  indices: ReadonlyArray<number>,
) => {
  if (indices.length !== upserts.length) {
    return
  }

  const threads: Array<ThreadSummary> = []

  for (const [i, row] of upserts.entries()) {
    const index = indices[i]

    if (index === undefined || index < threads.length) {
      return
    }

    while (threads.length < index) {
      const next = retained.next()

      if (next.done) {
        return
      }

      threads.push(next.value)
    }

    threads.push(row)
  }

  for (const row of retained) {
    threads.push(row)
  }

  return threads
}

const removeThreads = (
  retained: Map<ThreadId, ThreadSummary>,
  removals: ReadonlyArray<ThreadId>,
  allowAbsent: boolean,
) => {
  const seen = new Set(removals)

  if (seen.size !== removals.length) {
    return
  }

  for (const id of removals) {
    if (!retained.delete(id) && !allowAbsent) {
      return
    }
  }

  return seen
}

const reconcileThreads = (
  before: Workspace['threads'],
  threads: Workspace['threads'],
  delta: typeof WorkspaceSync.cases.Delta.Type | undefined,
  allowAbsentRemovals: boolean,
): Workspace['threads'] | undefined => {
  const retained = new Map(before.map((row) => [row.id, row]))

  const removals = delta === undefined ? [] : delta.removals
  const seen = removeThreads(retained, removals, allowAbsentRemovals)

  if (!seen) {
    return
  }

  const upserts: Array<ThreadSummary> = []

  for (const row of threads) {
    if (seen.has(row.id)) {
      return
    }

    seen.add(row.id)

    const old = retained.get(row.id)

    retained.delete(row.id)

    upserts.push(old !== undefined && sameThread(old, row) ? old : row)
  }

  return delta === undefined ? upserts : insertThreads(retained.values(), upserts, delta.indices)
}

const acceptsSync = (held: WorkspaceCursor | undefined, sync: typeof WorkspaceSync.Type) => {
  if (sync._tag === 'Snapshot') {
    return (
      held === undefined ||
      held.epoch !== sync.cursor.epoch ||
      held.sequence < sync.cursor.sequence ||
      sameCursor(held, sync.cursor)
    )
  }

  if (held === undefined) {
    return false
  }

  return sync._tag === 'Synchronized'
    ? sameCursor(held, sync.cursor)
    : sameCursor(held, sync.from) && follows(sync.from, sync.cursor)
}

const frameThreads = (
  before: Workspace['threads'],
  { sync, threads }: WireWorkspace,
  allowAbsentRemovals: boolean,
) => {
  switch (sync?._tag) {
    case 'Synchronized':
      return threads.length === 0 ? before : undefined
    case 'Delta':
      return threads.length === 0 && sync.removals.length === 0 && sync.indices.length === 0
        ? before
        : reconcileThreads(before, threads, sync, allowAbsentRemovals)
    default:
      return reconcileThreads(before, threads, undefined, false)
  }
}

const reconstructWorkspace = (
  previous: WorkspaceState | undefined,
  frame: WireWorkspace,
  allowAbsentRemovals: boolean,
): WorkspaceState | undefined => {
  const { sync, ...workspace } = frame

  if (sync !== undefined && !acceptsSync(previous?.cursor, sync)) {
    return
  }

  const threads = frameThreads(previous?.workspace.threads ?? [], frame, allowAbsentRemovals)

  return threads === undefined
    ? undefined
    : { workspace: { ...workspace, threads }, cursor: sync?.cursor }
}

export const applyWorkspaceFrame = (previous: WorkspaceState | undefined, frame: WireWorkspace) =>
  reconstructWorkspace(previous, frame, false)

const fields = [
  ...Object.keys(ThreadSummary.fields),
  ...Object.keys(ThreadGroup.fields),
  ...Object.keys(GroupLook.fields),
  ...Object.keys(SideChat.fields),
  ...Object.keys(ThreadLifecycle.fields),
  ...ThreadAlert.members.flatMap((alert) => Object.keys(alert.fields)),
  ...Object.keys(TeamLimitPause.fields),
]

const encoder = new TextEncoder()

export const workspaceProof = (workspace: Workspace) =>
  Digest.Digest.use((digest) =>
    digest.digestHex(Digest.sha256, encoder.encode(JSON.stringify(workspace.threads, fields))),
  ).pipe(Effect.provide(Digest.layerWebCrypto))

export const confirmWorkspaceFrame = Effect.fnUntraced(function* (
  held: WorkspaceState | undefined,
  frame: WireWorkspace,
  resuming: boolean,
) {
  if (!frame.sync || frame.sync._tag === 'Snapshot') {
    return applyWorkspaceFrame(held, frame)
  }

  const { proof } = frame.sync

  if (proof === undefined) {
    return resuming ? undefined : applyWorkspaceFrame(held, frame)
  }

  if (!resuming || !globalThis.crypto?.subtle) {
    return undefined
  }

  const applied = reconstructWorkspace(held, frame, true)

  return applied && (yield* workspaceProof(applied.workspace)) === proof ? applied : undefined
})
