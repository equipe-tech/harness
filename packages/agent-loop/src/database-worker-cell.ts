import type { Database } from 'bun:sqlite'

import { Schema } from 'effect'

import {
  CellCommit,
  cellLifecycleSql,
  cellRunState,
  planCellCommit,
  updateCellValuesSql,
} from './cell-commit.ts'
import type { CellCompletion } from './cell-commit.ts'
import { CellSnapshot, cellSnapshotSql } from './cell-snapshot.ts'
import type { AppendInput, CellReceipt } from './database-protocol.ts'

const decodeSnapshot = Schema.decodeUnknownOption(CellSnapshot)
const validCommit = Schema.is(CellCommit)

const readSnapshot = (db: Database, threadId: string) => {
  const row = db.query(cellSnapshotSql).get(threadId)

  if (row === null) {
    return []
  }

  const snapshot = decodeSnapshot(row)

  if (snapshot._tag === 'None') {
    throw new Error('Invalid cell storage.')
  }

  return snapshot.value.entries
}

const commit = (
  db: Database,
  threadId: string,
  event: CellCompletion,
  cell: typeof CellCommit.Type,
) => {
  const rows = db.query<{ readonly tag: string }, [string, string, string]>(cellLifecycleSql)
  const state = cellRunState(rows.all(threadId, event.runId, event.cellId))

  if (state === 'Inactive') {
    throw new Error('Cell is no longer active.')
  }

  const current = cell.writes.length === 0 ? [] : readSnapshot(db, threadId)
  const plan = planCellCommit(event, state, current, cell.writes, cell.stop)

  if (plan.entries !== undefined && !db.query(updateCellValuesSql).get(threadId, plan.entries)) {
    throw new Error('Cell values were not stored.')
  }

  return plan.event
}

export const applyCell = (db: Database, { threadId, events, cell }: AppendInput): CellReceipt => {
  const [event] = events

  if (events.length !== 1 || !event) {
    throw new Error('Expected one cell event.')
  }

  if (cell?._tag === 'Snapshot' && event._tag === 'CellStarted') {
    return { _tag: 'Started', snapshot: readSnapshot(db, threadId) }
  }

  if (event._tag !== 'CellEnded' || event.status !== 'Completed' || !validCommit(cell)) {
    throw new Error('Invalid cell completion.')
  }

  return { _tag: 'Ended', event: commit(db, threadId, { ...event, status: 'Completed' }, cell) }
}
