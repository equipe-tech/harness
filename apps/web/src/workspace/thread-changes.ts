import { ThreadGroup } from '@harness/contracts/coordination'
import { ThreadId } from '@harness/contracts/ids'
import { PlacementSide } from '@harness/contracts/thread-placement'
import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { placedThreads, raisedThread } from './thread-arrangement.ts'
import { canMarkUnread } from './thread-summary.ts'

const UnreadResult = Schema.Struct({
  kind: Schema.Literals(['Done', 'Failed']),
  sequence: Schema.NullOr(Schema.Natural),
  activity: ThreadSummary.fields.lastActivityAt,
})

export const HeldUnread = Schema.Struct({
  id: ThreadId,
  change: Schema.Natural,
  result: UnreadResult,
  detailSequence: Schema.NullOr(Schema.Natural),
})

export const unreadTarget = (row: ThreadSummary): typeof UnreadResult.Type => ({
  kind: row.status === 'Failed' ? 'Failed' : 'Done',
  sequence: row.alert?.sequence ?? null,
  activity: row.lastActivityAt,
})

const sameResult = (row: ThreadSummary, result: typeof UnreadResult.Type) =>
  result.kind === (row.status === 'Idle' ? 'Done' : row.status) &&
  (result.sequence === null
    ? !row.alert && row.lastActivityAt === result.activity
    : row.alert?.sequence === result.sequence)

export const heldUnreadResult = (held: typeof HeldUnread.Type | null, detail: ThreadDetail) =>
  held?.id === detail.id &&
  sameResult(detail, held.result) &&
  (held.result.sequence !== null ||
    held.detailSequence === null ||
    held.detailSequence === detail.sequence)

const ThreadEdit = Schema.TaggedUnion({
  Pin: {},
  Unpin: { previous: Schema.NullOr(Schema.Natural) },
  MarkUnread: { result: UnreadResult },
  Rename: { previous: Schema.String, title: Schema.NonEmptyString },
  Group: {
    operation: Schema.Natural,
    previous: Schema.NullOr(ThreadGroup.fields.id),
    group: Schema.NullOr(ThreadGroup),
  },
  Place: {
    operation: Schema.Natural,
    anchor: ThreadId,
    side: PlacementSide,
    group: Schema.optionalKey(Schema.NullOr(ThreadGroup)),
    position: Schema.NullOr(Schema.Finite),
  },
  Delete: {},
})

export const ThreadChange = Schema.Struct({
  id: ThreadId,
  sequence: Schema.Natural,
  edit: ThreadEdit,
  sending: Schema.Boolean,
  overlay: Schema.Boolean,
})

export type ThreadChange = typeof ThreadChange.Type

type Changes = ReadonlyArray<ThreadChange>

type MoveEdit = Extract<ThreadChange['edit'], { _tag: 'Pin' | 'Unpin' | 'Place' }>

const movesThread = (edit: ThreadChange['edit']): edit is MoveEdit =>
  edit._tag === 'Pin' || edit._tag === 'Unpin' || edit._tag === 'Place'

const withoutEarlierPlace = (changes: Changes, id: ThreadId): Changes =>
  changes.flatMap((change) => {
    if (change.id !== id || change.edit._tag !== 'Place') {
      return [change]
    }

    return change.sending ? [{ ...change, overlay: false }] : []
  })

export const startedThreadChange = (
  state: { readonly threadChanges: Changes; readonly threadChangeSequence: number },
  id: ThreadId,
  edit: ThreadChange['edit'],
) => {
  const sequence = state.threadChangeSequence + 1

  const earlier = movesThread(edit)
    ? withoutEarlierPlace(state.threadChanges, id)
    : state.threadChanges

  return {
    threadChangeSequence: sequence,
    threadChanges: [...earlier, { id, sequence, edit, sending: true, overlay: true }],
  }
}

const field = ({ edit }: ThreadChange) => (edit._tag === 'Unpin' ? 'Pin' : edit._tag)

export const sameThreadField = (left: ThreadChange, right: ThreadChange) =>
  left.id === right.id && field(left) === field(right)

export const withoutThreadChange = (changes: Changes, removed: ThreadChange): Changes => {
  const remaining = changes.filter((change) => change !== removed)
  const { edit } = removed

  if (edit._tag !== 'Rename') {
    return remaining
  }

  const next = remaining.find(
    (change) => change.sequence > removed.sequence && sameThreadField(removed, change),
  )

  return remaining.map((change) =>
    change === next && change.edit._tag === 'Rename'
      ? { ...change, edit: { ...change.edit, previous: edit.previous } }
      : change,
  )
}

const stillPinned = ({ pinnedAt }: ThreadSummary, previous: number | null) =>
  pinnedAt !== undefined && (previous === null || pinnedAt === previous)

const outstandingMove = (row: ThreadSummary, edit: MoveEdit) => {
  switch (edit._tag) {
    case 'Pin':
      return row.pinnedAt === undefined
    case 'Unpin':
      return stillPinned(row, edit.previous)
    case 'Place':
      return edit.position === null || row.position !== edit.position
  }
}

const outstanding = (row: ThreadSummary, edit: ThreadChange['edit']) => {
  switch (edit._tag) {
    case 'MarkUnread':
      return canMarkUnread(row) && sameResult(row, edit.result)
    case 'Rename':
      return row.title !== edit.title
    case 'Group':
      return (row.group?.id ?? null) === edit.previous
    case 'Delete':
      return true
    default:
      return outstandingMove(row, edit)
  }
}

export const pendingThreadChanges = (changes: Changes, workspace: Workspace): Changes => {
  const pending: Array<ThreadChange> = []

  for (const change of changes) {
    const row = workspace.threads.find((thread) => thread.id === change.id)

    if (
      change.overlay &&
      row &&
      (outstanding(row, change.edit) || pending.some((prior) => sameThreadField(prior, change)))
    ) {
      pending.push(change)
    }
  }

  return pending
}

export const deletedThreadChanges = (changes: Changes, id: ThreadId): Changes =>
  changes.flatMap((change) => {
    if (change.id !== id) {
      return [change]
    }

    return change.edit._tag === 'Delete' ? [{ ...change, sending: false }] : []
  })

export const deletingThread = (changes: Changes, id: ThreadId | null) =>
  changes.some((change) => change.id === id && change.edit._tag === 'Delete')

export const openedThreadChanges = (changes: Changes, id: ThreadId | null) =>
  changes.filter((change) => change.id !== id || change.edit._tag !== 'MarkUnread')

const regrouped = (row: ThreadSummary, group: typeof ThreadGroup.Type | null): ThreadSummary => {
  const { group: _, ...ungrouped } = row

  return group ? { ...ungrouped, group } : ungrouped
}

const changedRow = (row: ThreadSummary, { edit, sequence }: ThreadChange): ThreadSummary => {
  switch (edit._tag) {
    case 'Pin':
      return { ...row, pinnedAt: sequence }
    case 'Unpin': {
      const { pinnedAt: _, ...unpinned } = row

      return unpinned
    }
    case 'MarkUnread':
      return row.status === 'Failed' ? { ...row, unseenFailure: true } : { ...row, status: 'Done' }
    case 'Rename':
      return { ...row, title: edit.title }
    case 'Group':
      return regrouped(row, edit.group)
    case 'Place':
      return edit.group === undefined ? row : regrouped(row, edit.group)
    case 'Delete':
      return row
  }
}

const arrangedThreads = (threads: Workspace['threads'], pending: Changes) => {
  const placed = new Set<number>()
  let listed = threads

  for (const { edit, id } of pending) {
    if (edit._tag === 'Pin' || edit._tag === 'Unpin') {
      listed = raisedThread(listed, id)
    } else if (edit._tag === 'Place' && !placed.has(edit.operation)) {
      const { operation, anchor, side } = edit

      placed.add(operation)

      const ids = pending.flatMap((other) =>
        other.edit._tag === 'Place' && other.edit.operation === operation ? [other.id] : [],
      )

      listed = placedThreads(listed, new Set(ids), anchor, side)
    }
  }

  return listed
}

export const changedWorkspace = (workspace: Workspace, changes: Changes): Workspace => {
  const pending = pendingThreadChanges(changes, workspace)

  if (pending.length === 0) {
    return workspace
  }

  const byThread = Map.groupBy(pending, (change) => change.id)
  const threads: Array<ThreadSummary> = []

  for (const row of workspace.threads) {
    const edits = byThread.get(row.id)

    if (edits === undefined) {
      threads.push(row)
    } else if (!deletingThread(edits, row.id)) {
      threads.push(edits.reduce(changedRow, row))
    }
  }

  return { ...workspace, threads: arrangedThreads(threads, pending) }
}
