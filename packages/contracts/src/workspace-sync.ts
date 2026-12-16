import { Schema, TextDiff } from 'effect'

import { ThreadId } from './ids.ts'
import { ProviderName } from './provider-account.ts'
import { RecordedAt, RunFailure, ThreadSequence } from './thread-event.ts'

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
  alert: Schema.optionalKey(Schema.NullOr(ThreadAlert)),
  lastActivityAt: RecordedAt,
  runStartedAt: Schema.optionalKey(RecordedAt),
  coordinator: Schema.optionalKey(ThreadId),
  archivedAt: Schema.optionalKey(Schema.Natural),
  pinnedAt: Schema.optionalKey(Schema.Natural),
})

export type ThreadSummary = typeof ThreadSummary.Type

export const Workspace = Schema.Struct({
  threads: Schema.Array(ThreadSummary),
  preview: Schema.Boolean,
  archiveRevision: Schema.optionalKey(Schema.Natural),
})

export type Workspace = typeof Workspace.Type

export const WorkspaceCursor = Schema.Struct({
  epoch: Schema.NonEmptyString.check(Schema.isTrimmed()),
  sequence: Schema.Natural,
  fingerprint: Schema.NonEmptyString.check(Schema.isTrimmed()),
})

export type WorkspaceCursor = typeof WorkspaceCursor.Type

const WorkspaceSync = Schema.TaggedUnion({
  Snapshot: { cursor: WorkspaceCursor },
  Delta: {
    from: WorkspaceCursor,
    cursor: WorkspaceCursor,
    removals: Schema.Array(ThreadId),
    indices: Schema.Array(Schema.Natural),
  },
  Synchronized: { cursor: WorkspaceCursor },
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

const isCursor = Schema.is(WorkspaceCursor)
const isFrame = Schema.is(WireWorkspace)
const sameCursor = Schema.toEquivalence(WorkspaceCursor)
const sameThread = Schema.toEquivalence(ThreadSummary)
const sameThreads = Schema.toEquivalence(Workspace.fields.threads)
const diffThreads = TextDiff.diffWith(sameThread)

const follows = (from: WorkspaceCursor, cursor: WorkspaceCursor) =>
  from.epoch === cursor.epoch && cursor.sequence === from.sequence + 1

const maxChanges = 64

const fitsDeltaBudget = (upserts: number, removals: number, total: number) =>
  upserts + removals <= maxChanges && upserts * 2 <= total && removals <= total

const threadDelta = (before: Workspace['threads'], after: Workspace['threads']) => {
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

export const makeWorkspaceFrame = (
  previous: WorkspaceState | undefined,
  workspace: Workspace,
  cursor: WorkspaceCursor,
): WireWorkspace => {
  const snapshot: WireWorkspace = { ...workspace, sync: { _tag: 'Snapshot', cursor } }

  if (previous === undefined || !isCursor(previous.cursor)) {
    return snapshot
  }

  const from = previous.cursor

  if (sameCursor(from, cursor) && sameThreads(previous.workspace.threads, workspace.threads)) {
    return { ...workspace, threads: [], sync: { _tag: 'Synchronized', cursor } }
  }

  if (!follows(from, cursor)) {
    return snapshot
  }

  const delta = threadDelta(previous.workspace.threads, workspace.threads)

  if (delta === undefined) {
    return snapshot
  }

  const { threads, indices, removals } = delta

  return { ...workspace, threads, sync: { _tag: 'Delta', from, cursor, indices, removals } }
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

const reconcileThreads = (
  before: Workspace['threads'],
  threads: Workspace['threads'],
  delta: typeof WorkspaceSync.cases.Delta.Type | undefined,
): Workspace['threads'] | undefined => {
  const retained = new Map(before.map((row) => [row.id, row]))

  if (retained.size !== before.length) {
    return
  }

  const removals = delta === undefined ? [] : delta.removals
  const seen = new Set(removals)

  for (const id of removals) {
    if (!retained.delete(id)) {
      return
    }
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

  if (!isCursor(held)) {
    return false
  }

  return sync._tag === 'Synchronized'
    ? sameCursor(held, sync.cursor)
    : sameCursor(held, sync.from) && follows(sync.from, sync.cursor)
}

const frameThreads = (before: Workspace['threads'], { sync, threads }: WireWorkspace) => {
  switch (sync?._tag) {
    case 'Synchronized':
      return threads.length === 0 ? before : undefined
    case 'Delta':
      return threads.length === 0 && sync.removals.length === 0 && sync.indices.length === 0
        ? before
        : reconcileThreads(before, threads, sync)
    default:
      return reconcileThreads(before, threads, undefined)
  }
}

export const applyWorkspaceFrame = (
  previous: WorkspaceState | undefined,
  frame: WireWorkspace,
): WorkspaceState | undefined => {
  if (!isFrame(frame)) {
    return
  }

  const { sync, ...workspace } = frame

  if (sync !== undefined && !acceptsSync(previous?.cursor, sync)) {
    return
  }

  const threads = frameThreads(previous?.workspace.threads ?? [], frame)

  return threads === undefined
    ? undefined
    : { workspace: { ...workspace, threads }, cursor: sync?.cursor }
}
