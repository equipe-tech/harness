import type { Database } from 'bun:sqlite'

import { Option } from 'effect'

import {
  beginStatements,
  isAtPath,
  isLockState,
  journalMode,
  keepJournalInMemory,
  openConnection,
} from './lock-connection.ts'
import type { LockMode } from './lock-connection.ts'

const unlock = Option.liftThrowable((db: Database) => {
  db.query('ROLLBACK').run()

  return isLockState(db, 'main', 'Released') && isAtPath(db)
})

type IdleConnection = {
  readonly db: Database
  readonly discard: (db: Database) => void
}

const idle = new Map<string, IdleConnection>()

export const closeIdleConnection = (filename: string) => {
  const connection = idle.get(filename)

  if (connection) {
    idle.delete(filename)

    connection.discard(connection.db)
  }
}

export const makeRetainedLocks = (mode: LockMode, limit: number, open = openConnection) => {
  let connections = 0
  let supported = true
  let closed = false

  const discard = (db: Database) => {
    connections--

    db.close(true)
  }

  const idleFiles = () =>
    Array.from(idle).flatMap(([filename, connection]) =>
      connection.discard === discard ? [filename] : [],
    )

  const connect = (filename: string, create: boolean) => {
    closeIdleConnection(filename)

    if (connections >= limit) {
      idleFiles().slice(0, 1).forEach(closeIdleConnection)
    }

    if (connections >= limit) {
      return undefined
    }

    const db = open(filename, create)

    connections++

    return db
  }

  const release = (filename: string, db: Database) => {
    if (Option.contains(unlock(db), true) && !closed) {
      idle.set(filename, { db, discard })
    } else {
      discard(db)
    }
  }

  const lease = (filename: string, db: Database, acquire: () => boolean) => {
    let held = false

    try {
      held = acquire()

      return held ? () => release(filename, db) : undefined
    } finally {
      if (!held) {
        discard(db)
      }
    }
  }

  const lock = (db: Database) => {
    db.query(beginStatements[mode]).run()

    return isLockState(db, 'main', mode)
  }

  const reuse = (filename: string) => {
    const connection = idle.get(filename)

    if (connection?.discard !== discard) {
      return undefined
    }

    idle.delete(filename)

    const { db } = connection

    return lease(filename, db, () => isAtPath(db) && lock(db))
  }

  const reserve = (filename: string, create: boolean) => {
    const db = connect(filename, create)

    if (!db) {
      return undefined
    }

    return lease(filename, db, () => {
      if (journalMode(db, 'main') !== 'delete') {
        return false
      }

      keepJournalInMemory(db, 'main')

      supported = lock(db)

      return supported
    })
  }

  return {
    reserve: (filename: string, create = true): (() => void) | undefined =>
      supported && !closed ? (reuse(filename) ?? reserve(filename, create)) : undefined,
    close: () => {
      closed = true

      idleFiles().forEach(closeIdleConnection)
    },
  }
}
