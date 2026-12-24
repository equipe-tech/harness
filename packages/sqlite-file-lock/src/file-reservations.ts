import { Database, SQLiteError } from 'bun:sqlite'

import {
  beginStatements,
  isLockState,
  journalMode,
  keepJournalInMemory,
} from './lock-connection.ts'
import type { LockMode } from './lock-connection.ts'
import { closeIdleConnection, makeRetainedLocks } from './retained-locks.ts'

const retainedConnections = 16

type Group = {
  readonly db: Database
  readonly used: Set<number>
  retiring: boolean
}

const makeGroup = (open: () => Database): Group => {
  const db = open()

  try {
    db.run('PRAGMA busy_timeout = 0')

    db.run('PRAGMA locking_mode = EXCLUSIVE')

    return { db, used: new Set(), retiring: false }
  } catch (error) {
    db.close()

    throw error
  }
}

const reserve = (db: Database, alias: string, mode: LockMode) => {
  keepJournalInMemory(db, alias)

  db.run(beginStatements[mode])

  db.run('ROLLBACK')

  return isLockState(db, alias, mode)
}

const attachmentRejected = (error: unknown) =>
  error instanceof SQLiteError && error.code === 'SQLITE_ERROR'

const reservations = (mode: LockMode, open: () => Database) => {
  const available = new Set<Group>()
  let capacity = Infinity
  let supported = true

  const updateAvailability = (group: Group) => {
    if (group.retiring || group.used.size >= capacity) {
      available.delete(group)
    } else {
      available.add(group)
    }
  }

  const claimSlot = (group: Group) => {
    const { used } = group
    let index = 0

    while (used.has(index)) {
      index++
    }

    used.add(index)

    updateAvailability(group)

    return index
  }

  const take = (filename: string, existing?: Group): (() => void) | undefined => {
    closeIdleConnection(filename)

    const group = existing ?? makeGroup(open)
    const { db, used } = group
    const index = claimSlot(group)
    const alias = `lease${index}`
    let attached = false

    const release = () => {
      used.delete(index)

      if (used.size === 0) {
        available.delete(group)

        db.close()

        return
      }

      try {
        if (db.inTransaction) {
          db.run('ROLLBACK')
        }

        if (attached) {
          db.run(`DETACH DATABASE ${alias}`)
        }
      } catch (error) {
        available.delete(group)

        group.retiring = true

        throw error
      }

      updateAvailability(group)
    }

    let held = false

    try {
      db.run(`ATTACH DATABASE ? AS ${alias}`, [filename])

      attached = true

      if (journalMode(db, alias) !== 'delete') {
        return undefined
      }

      supported = reserve(db, alias, mode)

      held = supported

      return held ? release : undefined
    } catch (error) {
      if (!attached && existing && attachmentRejected(error)) {
        const retry = take(filename)

        if (retry) {
          capacity = Math.min(capacity, used.size - 1)
        }

        return retry
      }

      throw error
    } finally {
      if (!held) {
        release()
      }
    }
  }

  return (filename: string) =>
    supported ? take(filename, available.values().next().value) : undefined
}

export const makeFileReservations = (
  open = () => new Database(':memory:'),
  retained = retainedConnections,
) => {
  const reservationsFor = (mode: LockMode) => {
    const recent = makeRetainedLocks(mode, retained)
    const grouped = reservations(mode, open)

    return {
      close: recent.close,
      reserve: (filename: string) => recent.reserve(filename) ?? grouped(filename),
      claim: (filename: string) => recent.reserve(filename, false),
    }
  }

  const immediate = reservationsFor('Immediate')
  const exclusive = reservationsFor('Exclusive')

  return {
    Immediate: immediate.reserve,
    claim: immediate.claim,
    Exclusive: exclusive.reserve,
    close: () => {
      immediate.close()

      exclusive.close()
    },
  }
}
