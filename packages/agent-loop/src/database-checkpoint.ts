import type { Database } from 'bun:sqlite'

import { checkpointLimits } from './database-checkpoint-limits.ts'
import type { WorkerRequest, WorkerResponse } from './database-protocol.ts'

type ScheduleIdle = (task: () => void) => () => void

const scheduleIdle: ScheduleIdle = (task) => {
  const timer = setTimeout(task, 250)

  return () => clearTimeout(timer)
}

const committedEnd = (request: WorkerRequest, reply: WorkerResponse) => {
  if (request._tag !== 'Append' || reply._tag !== 'Append') {
    return false
  }

  return reply.value.some(
    (member, index) =>
      member._tag === 'Committed' &&
      request.group[index]?.events.some(
        (event, i) => i < member.receipts.length && event._tag === 'RunEnded',
      ),
  )
}

const restart = (db: Database) => {
  const timeout = db.query<{ readonly timeout: number }, []>('PRAGMA busy_timeout').get()

  if (!timeout) {
    return
  }

  db.run('PRAGMA busy_timeout = 0')

  try {
    db.query('PRAGMA main.wal_checkpoint(RESTART)').get()
  } catch {
    return
  } finally {
    db.run(`PRAGMA busy_timeout = ${timeout.timeout}`)
  }
}

const checkpointPolicy = (db: Database, filename: string, pageSize: number, idle: ScheduleIdle) => {
  const { frames, maximum, idleBytes, pressureBytes } = checkpointLimits(pageSize)
  const wal = filename + '-wal'

  db.run(`PRAGMA wal_autocheckpoint = ${frames}`)

  let logBytes = 0
  let nextRestart = maximum
  let pending = false
  let cancel: (() => void) | undefined

  const checkpoint = () => {
    cancel = undefined

    if (db.inTransaction) {
      return
    }

    pending = false

    nextRestart = maximum

    try {
      db.query('PRAGMA main.wal_checkpoint(PASSIVE)').get()
    } catch {
      return
    }
  }

  const admit = () => {
    if (!db.inTransaction && logBytes >= nextRestart) {
      restart(db)

      nextRestart = logBytes + pressureBytes
    }
  }

  const before = (request: WorkerRequest) => {
    cancel?.()

    cancel = undefined

    if (
      (request._tag === 'Query' || request._tag === 'Values') &&
      typeof request.text === 'string' &&
      !db.inTransaction &&
      logBytes >= nextRestart &&
      (!db.query(request.text).readonly || /^\s*(?:BEGIN|SAVEPOINT)\b/i.test(request.text)) &&
      !/^\s*PRAGMA\s+(?:main\.)?wal_checkpoint\b/i.test(request.text)
    ) {
      admit()
    }
  }

  const observe = (request: WorkerRequest, reply: WorkerResponse) => {
    if (request._tag !== 'Close' && !db.inTransaction) {
      logBytes = Bun.file(wal).size

      if (logBytes < maximum) {
        nextRestart = maximum
      }

      pending ||= logBytes >= idleBytes
    }

    pending ||= committedEnd(request, reply)

    if (pending && !db.inTransaction) {
      cancel = idle(checkpoint)
    }
  }

  return { admit, before, observe }
}

export const makeWalCheckpoint = (db: Database, idle: ScheduleIdle = scheduleIdle) => {
  try {
    const mode = db.query<{ readonly journal_mode: string }, []>('PRAGMA main.journal_mode').get()
    const page = db.query<{ readonly page_size: number }, []>('PRAGMA main.page_size').get()

    if (mode?.journal_mode !== 'wal' || !page) {
      return undefined
    }

    const main = db.query<{ readonly file: string }, []>('PRAGMA database_list').get()

    return main?.file ? checkpointPolicy(db, main.file, page.page_size, idle) : undefined
  } catch {
    return undefined
  }
}
