import type { Database, SQLQueryBindings } from 'bun:sqlite'

import { Predicate } from 'effect'

import type { AppendWrite } from '../../../../packages/agent-loop/src/database-protocol.ts'
import { appendEvents } from '../../../../packages/agent-loop/src/database-worker-append.ts'
import { checkpoint } from '../event-storage.ts'
import type { Record } from './observed-database.ts'
import type { StatementStep, TraceWrite } from './writer-trace.ts'

const beginImmediate = (db: Database) => {
  db.run('PRAGMA busy_timeout = 0')

  db.run('BEGIN IMMEDIATE')

  db.run('PRAGMA busy_timeout = 5000')
}

export const appendWrite = ({ cell, ...write }: TraceWrite): AppendWrite => {
  if (cell?._tag !== 'Commit') {
    return cell === undefined ? write : { ...write, cell }
  }

  const { stopped, ...commit } = cell
  const stop = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)

  new Int32Array(stop).fill(stopped ? 1 : 0)

  return { ...write, cell: { ...commit, stop } }
}

export const appendGroup = async (
  db: Database,
  group: ReadonlyArray<AppendWrite>,
  record: Record,
) => {
  const started = Bun.nanoseconds()
  let entered: number | undefined

  const results = await appendEvents(db, group, (connection) => {
    entered = Bun.nanoseconds()

    beginImmediate(connection)

    record('begin', Bun.nanoseconds() - entered)

    return Promise.resolve()
  })

  const ended = Bun.nanoseconds()

  record('append', ended - started)

  if (entered !== undefined) {
    record('encode', entered - started)

    record('transaction', ended - entered)
  }

  return results
}

const binding = (value: unknown): SQLQueryBindings => {
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }

  switch (typeof value) {
    case 'string':
    case 'number':
    case 'bigint':
    case 'boolean':
      return value
    default:
      return Predicate.isNullish(value) ? null : String(value)
  }
}

const execute = (db: Database, { _tag, text, params, safeIntegers }: StatementStep) => {
  if (params.length === 0 && text === 'PRAGMA wal_checkpoint(TRUNCATE)') {
    checkpoint(db)

    return
  }

  if (params.length === 0 && text.trim() === 'BEGIN IMMEDIATE') {
    beginImmediate(db)

    return
  }

  const statement = db.query<object, Array<SQLQueryBindings>>(text)

  statement.safeIntegers(safeIntegers)

  if (_tag === 'Query') {
    statement.all(...params.map(binding))
  } else {
    statement.values(...params.map(binding))
  }
}

export const statementFails = (db: Database, step: StatementStep, record: Record) => {
  const started = Bun.nanoseconds()

  try {
    execute(db, step)

    return false
  } catch {
    return true
  } finally {
    record('statement', Bun.nanoseconds() - started)
  }
}
