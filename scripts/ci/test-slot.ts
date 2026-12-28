import { Database, SQLiteError } from 'bun:sqlite'
import { chmod, mkdir } from 'node:fs/promises'
import { availableParallelism, homedir } from 'node:os'
import { dirname, join } from 'node:path'

import type { TestRun } from './test-run.ts'

const userSlot = join(homedir(), '.cache', 'harness', 'test-slot.sqlite')
const pollMilliseconds = 250

export const waitingMessage = 'Waiting for a full test run in another checkout to finish.'

const longestWaitMilliseconds = 20 * 60 * 1000

const claim = (slot: Database) => {
  try {
    slot.run('BEGIN EXCLUSIVE')

    return true
  } catch (error) {
    if (error instanceof SQLiteError && error.code === 'SQLITE_BUSY') {
      return false
    }

    throw error
  }
}

export const withTestSlot = async <A>(
  metrics: TestRun,
  run: () => Promise<A>,
  {
    file = userSlot,
    longestWait = longestWaitMilliseconds,
    pause = Bun.sleep,
  }: {
    readonly file?: string
    readonly longestWait?: number
    readonly pause?: (milliseconds: number) => Promise<void>
  } = {},
): Promise<A> => {
  metrics.slot = 'error'

  const directory = dirname(file)

  await mkdir(directory, { recursive: true })

  await chmod(directory, 0o700)

  using slot = new Database(file, { create: true })

  slot.run('PRAGMA busy_timeout = 0')

  if (claim(slot)) {
    metrics.slot = 'free'
  } else {
    const start = metrics.now()

    try {
      console.log(waitingMessage)

      const deadline = metrics.now() + longestWait

      while (!claim(slot)) {
        if (metrics.now() >= deadline) {
          metrics.slot = 'timeout'

          break
        }

        await pause(pollMilliseconds)
      }
    } finally {
      metrics.waitMs = Math.round(metrics.now()) - Math.round(start)
    }

    if (metrics.slot === 'timeout') {
      console.log('The other test run is still active. Starting anyway.')
    } else {
      metrics.slot = 'waited'
    }
  }

  return await run()
}

export const withSlotForFiles = <A>(
  files: ReadonlyArray<string>,
  metrics: TestRun,
  run: () => Promise<A>,
): Promise<A> => (files.length > availableParallelism() ? withTestSlot(metrics, run) : run())
