import type { Database } from 'bun:sqlite'

import type { WorkerRequest } from './database-protocol.ts'

export const writerBusyTimeoutMs = 5000

export const isBusyError = (cause: unknown): boolean => {
  if (typeof cause !== 'object' || cause === null) {
    return false
  }

  const code = 'code' in cause ? cause.code : undefined

  if (
    typeof code === 'string' &&
    (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED'))
  ) {
    return true
  }

  const errno = 'errno' in cause ? cause.errno : undefined

  return typeof errno === 'number' && ((errno & 0xff) === 5 || (errno & 0xff) === 6)
}

const waitForWriter = (attempt: number) =>
  Bun.sleep(attempt < 8 ? 1 : Math.min(2 ** (attempt - 7), 16))

export const makeWriterAdmission = (db: Database, wal: boolean) => {
  let waits = true

  const setWaits = (enabled: boolean) => {
    if (waits !== enabled) {
      db.run(`PRAGMA busy_timeout = ${enabled ? writerBusyTimeoutMs : 0}`)

      waits = enabled
    }
  }

  const begin = async () => {
    const deadline = performance.now() + writerBusyTimeoutMs
    let attempt = 0

    setWaits(false)

    try {
      while (true) {
        try {
          db.query('BEGIN IMMEDIATE').run()

          return
        } catch (error) {
          if (!isBusyError(error) || performance.now() >= deadline) {
            throw error
          }

          await waitForWriter(attempt)

          attempt += 1
        }
      }
    } finally {
      setWaits(!wal)
    }
  }

  const prepare = (request: WorkerRequest) => {
    if (request._tag !== 'Append') {
      setWaits(true)
    }
  }

  return { begin, prepare }
}
