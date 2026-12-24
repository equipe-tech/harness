import { Database, SQLiteError } from 'bun:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const machineSlot = join(tmpdir(), 'harness-test-slot.sqlite')
const pollMilliseconds = 250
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

export const withTestSlot = async <A>(run: () => Promise<A>, file = machineSlot): Promise<A> => {
  using slot = new Database(file, { create: true })

  slot.run('PRAGMA busy_timeout = 0')

  if (!claim(slot)) {
    console.log('Waiting for a full test run in another checkout to finish.')

    const deadline = performance.now() + longestWaitMilliseconds

    while (!claim(slot)) {
      if (performance.now() > deadline) {
        console.log('The other test run is still active after 20 minutes. Starting anyway.')

        break
      }

      await Bun.sleep(pollMilliseconds)
    }
  }

  return await run()
}
