import type { Database } from 'bun:sqlite'

import type { Record } from './observed-database.ts'

const automaticFrames = 1000
const indexVersion = 3_007_000
const lastFrameOffset = 16
const backfilledOffset = 96

export const checkpointPolicies = ['auto', 'split', 'none'] as const

export type CheckpointPolicy = (typeof checkpointPolicies)[number]

type Wal = { readonly frames: number; readonly checkpointed: number }

const readWalIndex = (path: string) => {
  const index = Bun.mmap(`${path}-shm`)
  const view = new DataView(index.buffer, index.byteOffset, index.byteLength)

  if (view.getUint32(0, true) !== indexVersion) {
    throw new Error('SQLite uses an unknown WAL index format')
  }

  return (): Wal => ({
    frames: view.getUint32(lastFrameOffset, true),
    checkpointed: view.getUint32(backfilledOffset, true),
  })
}

const writtenFrames = (before: Wal, after: Wal) => {
  if (
    after.frames === 0 ||
    (after.frames === before.frames && after.checkpointed === before.checkpointed)
  ) {
    return 0
  }

  return before.checkpointed === before.frames ? after.frames : after.frames - before.frames
}

export const observeWal = (db: Database, path: string, policy: CheckpointPolicy) => {
  db.run(`PRAGMA wal_autocheckpoint = ${policy === 'auto' ? automaticFrames : 0}`)

  if (policy === 'auto') {
    return undefined
  }

  const read = readWalIndex(path)
  const move = db.prepare('PRAGMA wal_checkpoint(PASSIVE)')

  let previous = read()

  return (record: Record) => {
    const current = read()
    const written = writtenFrames(previous, current)

    previous = current

    if (
      policy === 'split' &&
      current.frames >= automaticFrames &&
      current.checkpointed < current.frames
    ) {
      const started = Bun.nanoseconds()

      move.get()

      record('checkpoint', Bun.nanoseconds() - started)

      previous = read()
    }

    return written
  }
}
