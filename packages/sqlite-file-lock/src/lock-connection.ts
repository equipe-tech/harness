import { constants, Database } from 'bun:sqlite'

import { Option } from 'effect'

export type LockMode = 'Immediate' | 'Exclusive'

const lockStates = { Released: 0, Immediate: 2, Exclusive: 4 } as const

const control = Option.liftThrowable((db: Database, alias: string, operation: number) => {
  const state = new Int32Array(2)

  return db.fileControl(alias, operation, state) === 0 ? state[0] : undefined
})

export const isLockState = (db: Database, alias: string, state: keyof typeof lockStates) =>
  Option.contains(control(db, alias, constants.SQLITE_FCNTL_LOCKSTATE), lockStates[state])

export const isAtPath = (db: Database) =>
  Option.contains(control(db, 'main', constants.SQLITE_FCNTL_HAS_MOVED), 0)

export const journalMode = (db: Database, alias: string) => {
  using statement = db.prepare<{ journal_mode: string }, []>(`PRAGMA ${alias}.journal_mode`)

  return statement.get()?.journal_mode
}

export const openConnection = (filename: string, create = true) => {
  const db = new Database(filename, { create, readwrite: true })

  try {
    db.run('PRAGMA busy_timeout = 0')

    return db
  } catch (error) {
    db.close()

    throw error
  }
}

export const beginStatements = {
  Immediate: 'BEGIN IMMEDIATE',
  Exclusive: 'BEGIN EXCLUSIVE',
} as const

export const keepJournalInMemory = (db: Database, alias: string) => {
  db.run(`PRAGMA ${alias}.journal_mode = MEMORY`)
}
