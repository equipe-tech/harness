import { ThreadId } from '@harness/contracts/ids'
import type { Workspace } from '@harness/contracts/workspace-rpc'
import {
  fitsDeltaBudget,
  makeWorkspaceFrame,
  WorkspaceCursor,
} from '@harness/contracts/workspace-sync'
import type { ThreadSummary, WireWorkspace, threadDelta } from '@harness/contracts/workspace-sync'
import { Effect, Option, Schema, Stream } from 'effect'

import type { makeWorkspaceFeed } from './workspace-watch.ts'
import type { WorkspaceReader } from './workspace.ts'

type Journal = NonNullable<WorkspaceReader['Service']['journal']>

const readCursor = Schema.decodeOption(Schema.fromJsonString(WorkspaceCursor), {
  onExcessProperty: 'error',
})

const resumeCursor = (header: string | undefined) => {
  if (!header || header.length > 512) {
    return
  }

  const cursor = Option.getOrUndefined(readCursor(header))

  return cursor?.checkpoint && cursor.sequence < Number.MAX_SAFE_INTEGER ? cursor : undefined
}

const isThread = Schema.is(ThreadId)

const changedRows = (
  workspace: Workspace,
  changes: ReadonlyArray<{ readonly kind: 'Thread' | 'Project'; readonly id: string }>,
) => {
  const missing = new Set<ThreadId>()

  for (const change of changes) {
    if (change.kind === 'Project' || !isThread(change.id)) {
      return
    }

    missing.add(change.id)
  }

  const threads: Array<ThreadSummary> = []
  const indices: Array<number> = []

  for (const [index, row] of workspace.threads.entries()) {
    if (missing.delete(row.id)) {
      threads.push(row)

      indices.push(index)
    }
  }

  return fitsDeltaBudget(threads.length, missing.size, workspace.threads.length)
    ? { threads, indices, removals: [...missing] }
    : undefined
}

const planReplay = Effect.fnUntraced(function* (
  journal: Journal,
  from: WorkspaceCursor,
  workspace: Workspace,
) {
  const checkpoint = journal.checkpoint(workspace)

  if (!checkpoint || checkpoint.epoch !== from.checkpoint?.epoch) {
    return
  }

  const batch = yield* journal
    .read(from.checkpoint, checkpoint)
    .pipe(Effect.orElseSucceed(() => null))

  if (
    !batch?.changes ||
    batch.cursor.epoch !== checkpoint.epoch ||
    batch.cursor.sequence !== checkpoint.sequence
  ) {
    return
  }

  if (batch.changes.length === 0) {
    return { _tag: 'Synchronized' } as const
  }

  const rows = changedRows(workspace, batch.changes)

  return rows && ({ _tag: 'Delta', rows, checkpoint } as const)
})

const replay = Effect.fnUntraced(function* (
  journal: Journal,
  from: WorkspaceCursor,
  workspace: Workspace,
): Effect.fn.Return<WireWorkspace | undefined> {
  const plan = yield* planReplay(journal, from, workspace)

  if (!plan) {
    return
  }

  const proof = yield* journal.proof(workspace)

  if (Option.isNone(proof)) {
    return
  }

  if (plan._tag === 'Synchronized') {
    return {
      ...workspace,
      threads: [],
      sync: { _tag: 'Synchronized', cursor: from, proof: proof.value },
    }
  }

  const { rows, checkpoint } = plan

  const cursor = {
    epoch: from.epoch,
    sequence: from.sequence + 1,
    fingerprint: crypto.randomUUID(),
    checkpoint,
  }

  return {
    ...workspace,
    threads: rows.threads,
    sync: {
      _tag: 'Delta',
      cursor,
      from,
      indices: rows.indices,
      removals: rows.removals,
      proof: proof.value,
    },
  }
})

const liveFrame = (
  before: WorkspaceCursor | undefined,
  base: Workspace | undefined,
  delta: ReturnType<typeof threadDelta>,
  workspace: Workspace,
  journal: Journal | undefined,
) => {
  const checkpoint = journal?.checkpoint(workspace)
  const continued = before && before.sequence < Number.MAX_SAFE_INTEGER

  const cursor: WorkspaceCursor = {
    epoch: continued ? before.epoch : crypto.randomUUID(),
    sequence: continued ? before.sequence + 1 : 1,
    fingerprint: crypto.randomUUID(),
    ...(checkpoint && { checkpoint }),
  }

  if (continued && delta) {
    const { threads, indices, removals } = delta

    return {
      ...workspace,
      threads,
      sync: { _tag: 'Delta', from: before, cursor, indices, removals },
    } satisfies WireWorkspace
  }

  return makeWorkspaceFrame(base && { workspace: base, cursor: before }, workspace, cursor)
}

export const workspaceFrames = (
  feed: Effect.Success<ReturnType<typeof makeWorkspaceFeed>>,
  journal: Journal | undefined,
  header?: string,
) =>
  Stream.unwrap(
    Effect.map(feed.acquireBase, (advance) => {
      const from = journal && resumeCursor(header)
      let cursor: WorkspaceCursor | undefined

      return (header ? feed.fresh : feed.watch).pipe(
        Stream.mapEffect((workspace) =>
          Effect.gen(function* () {
            const { base, delta } = advance(workspace)

            const recovered =
              !cursor && journal && from ? yield* replay(journal, from, workspace) : undefined

            const frame =
              recovered ??
              liveFrame(base || delta ? cursor : undefined, base, delta, workspace, journal)

            cursor = frame.sync?.cursor

            return frame
          }),
        ),
      )
    }),
  )
