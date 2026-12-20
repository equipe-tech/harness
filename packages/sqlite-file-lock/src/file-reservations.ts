import { constants, Database } from 'bun:sqlite'

import { Option } from 'effect'

const capacity = 8
const reserved = 2
const exclusive = 4

type Mode = 'Immediate' | 'Exclusive'

type Group = {
  readonly db: Database
  readonly used: Set<number>
  retiring: boolean
}

const makeGroup = (): Group => {
  const db = new Database(':memory:')

  try {
    db.run('PRAGMA busy_timeout = 0')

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

  db.run(`PRAGMA ${alias}.locking_mode = EXCLUSIVE`)

  db.run(mode === 'Exclusive' ? 'BEGIN EXCLUSIVE' : 'BEGIN IMMEDIATE')

  db.run('ROLLBACK')

  return Option.contains(lockState(db, alias), mode === 'Exclusive' ? exclusive : reserved)
}

const reservations = (mode: Mode) => {
  const available = new Set<Group>()
  let supported = true

  return (filename: string) => {
    if (!supported) {
      return undefined
    }

    const group = available.values().next().value ?? makeGroup()
    const { db, used } = group
    let index = 0

    while (used.has(index)) {
      index++
    }

    const alias = `lease${index}`

    used.add(index)

    if (used.size === capacity) {
      available.delete(group)
    } else {
      available.add(group)
    }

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

      if (!group.retiring) {
        available.add(group)
      }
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
    } finally {
      if (!held) {
        release()
      }
    }
  }
}

export const makeFileReservations = () => ({
  Immediate: reservations('Immediate'),
  Exclusive: reservations('Exclusive'),
})
