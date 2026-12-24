import { Database, SQLiteError } from 'bun:sqlite'

import { Effect, FileSystem, Result } from 'effect'

import { makeFileReservations } from './file-reservations.ts'
import { SqliteFileLock } from './sqlite-file-lock.ts'
import type { PeerCommand } from './start-lock-peer.fixture.ts'

const existingDirectory = FileSystem.layerNoop({
  exists: () => Effect.succeed(true),
  makeDirectory: () => Effect.void,
})

const grouped = makeFileReservations(undefined, 0)

const attempt = (filename: string, mode: 'Immediate' | 'Exclusive') => {
  try {
    const release = grouped[mode](filename)

    release?.()

    return release ? 'taken' : 'unsupported'
  } catch (error) {
    if (error instanceof SQLiteError) {
      return error.code
    }

    throw error
  }
}

const inspect = (filename: string) =>
  Effect.gen(function* () {
    const dedicated = yield* Effect.result(SqliteFileLock.hold(filename, 'Immediate', Effect.void))

    return {
      active: yield* SqliteFileLock.isActive(filename),
      dedicated: Result.isSuccess(dedicated),
      immediate: attempt(filename, 'Immediate'),
      exclusive: attempt(filename, 'Exclusive'),
    }
  }).pipe(Effect.provide(existingDirectory))

let held: Database | undefined

const run = (command: PeerCommand) => {
  switch (command._tag) {
    case 'Inspect':
      return inspect(command.filename)
    case 'Hold':
      return Effect.sync(() => {
        held = new Database(command.filename)

        held.run('BEGIN EXCLUSIVE')
      })
    case 'Release':
      return Effect.sync(() => {
        held?.run('ROLLBACK')

        held?.close()
      })
  }
}

process.on('message', (command: PeerCommand) => {
  Effect.runFork(
    Effect.tap(run(command), (status) => Effect.sync(() => process.send?.(status ?? 'done'))),
  )
})

process.send?.('ready')
