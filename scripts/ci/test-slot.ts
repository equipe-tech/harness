import { Database, SQLiteError } from 'bun:sqlite'
import { chmod, mkdir } from 'node:fs/promises'
import { availableParallelism, homedir } from 'node:os'
import { dirname, join } from 'node:path'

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
  run: () => Promise<A>,
  file = userSlot,
  longestWait = longestWaitMilliseconds,
): Promise<A> => {
  const directory = dirname(file)

  await mkdir(directory, { recursive: true })

  await chmod(directory, 0o700)

  using slot = new Database(file, { create: true })

  slot.run('PRAGMA busy_timeout = 0')

  if (!claim(slot)) {
    console.log(waitingMessage)

    const deadline = performance.now() + longestWait

    while (!claim(slot)) {
      if (performance.now() >= deadline) {
        console.log('The other test run is still active. Starting anyway.')

        break
      }

      await Bun.sleep(pollMilliseconds)
    }
  }

  return await run()
}

export const withSlotForFiles = <A>(
  files: ReadonlyArray<string>,
  run: () => Promise<A>,
): Promise<A> => (files.length > availableParallelism() ? withTestSlot(run) : run())
