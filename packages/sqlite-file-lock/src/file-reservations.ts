import { constants, Database, SQLiteError } from 'bun:sqlite'

import { Option } from 'effect'

const reserved = 2
const exclusive = 4

type Mode = 'Immediate' | 'Exclusive'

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

const lockState = Option.liftThrowable((db: Database, alias: string) => {
  const state = new Int32Array(2)

  return db.fileControl(alias, constants.SQLITE_FCNTL_LOCKSTATE, state) === 0 ? state[0] : undefined
})

const journalMode = (db: Database, alias: string) => {
  using statement = db.prepare<{ journal_mode: string }, []>(`PRAGMA ${alias}.journal_mode`)

  return statement.get()?.journal_mode
}

const reserve = (db: Database, alias: string, mode: Mode) => {
  db.run(`PRAGMA ${alias}.journal_mode = MEMORY`)

  db.run(mode === 'Exclusive' ? 'BEGIN EXCLUSIVE' : 'BEGIN IMMEDIATE')

  db.run('ROLLBACK')

  return Option.contains(lockState(db, alias), mode === 'Exclusive' ? exclusive : reserved)
}

const attachmentRejected = (error: unknown) =>
  error instanceof SQLiteError && error.code === 'SQLITE_ERROR'

const reservations = (mode: Mode, open: () => Database) => {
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

export const makeFileReservations = (open = () => new Database(':memory:')) => ({
  Immediate: reservations('Immediate', open),
  Exclusive: reservations('Exclusive', open),
})
