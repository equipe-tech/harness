import { Effect, FileSystem, Option } from 'effect'

import {
  indexConfig,
  listedRecords,
  snapshotGit,
  snapshotGitText,
  SnapshotUnsupported,
} from './run-snapshot-git.ts'
import { updateIndex } from './run-snapshot-index-claim.ts'
import type { Scratch } from './run-snapshot-objects.ts'
import type { SnapshotRepository } from './run-snapshot-repository.ts'

const flaggedLimit = 1024 * 1024
const listingLimit = 256 * 1024 * 1024

const flaggedRecords = Effect.fnUntraced(function* (
  { cwd, sparse }: SnapshotRepository,
  scratch: Scratch,
) {
  const { stdout } = yield* snapshotGit(
    cwd,
    [...indexConfig, 'ls-files', '--full-name', '--sparse', '--stage', '-v', '-z'],
    { env: scratch.environment, limit: listingLimit, encoding: 'latin1' },
  )

  const records = listedRecords(stdout).filter((record) => /^[a-zS]/u.test(record))

  if (sparse && records.some((record) => record.startsWith('s'))) {
    return undefined
  }

  const flagged = records.filter((record) => !sparse || !record.startsWith('S'))
  const skipped = records.filter((record) => sparse && /^S.*[^/]$/su.test(record))

  return { flagged: flagged.map((record) => record.slice(2)), skipped }
})

const pathOf = (record: string) => record.slice(record.indexOf('\t') + 1)

const selectedRecords = Effect.fnUntraced(function* (
  cwd: string,
  scratch: Scratch,
  skipped: ReadonlyArray<string>,
) {
  if (skipped.length === 0) {
    return []
  }

  const { stdout } = yield* snapshotGit(
    cwd,
    [...indexConfig, 'sparse-checkout', 'check-rules', '-z'],
    {
      input: `${skipped.map(pathOf).join('\0')}\0`,
      env: scratch.environment,
      encoding: 'latin1',
    },
  )

  const selected = new Set(stdout.split('\0'))

  return skipped.flatMap((record) => (selected.has(pathOf(record)) ? [record.slice(2)] : []))
})

const clearFlags = Effect.fnUntraced(function* (repository: SnapshotRepository, scratch: Scratch) {
  const records = yield* flaggedRecords(repository, scratch)

  if (records === undefined) {
    return false
  }

  const flagged = [
    ...records.flagged,
    ...(yield* selectedRecords(repository.cwd, scratch, records.skipped)),
  ]

  const size = flagged.reduce((total, record) => total + record.length, 0)

  if (size > flaggedLimit || flagged.some((record) => record.startsWith('160000 '))) {
    return false
  }

  if (flagged.length > 0) {
    yield* updateIndex(repository.cwd, scratch, flagged, 'latin1')
  }

  return true
})

const copyUserIndex = Effect.fnUntraced(function* (
  repository: SnapshotRepository,
  scratch: Scratch,
) {
  const fs = yield* FileSystem.FileSystem
  const { mtime } = yield* fs.stat(repository.index)

  const seconds = Option.match(mtime, {
    onNone: () => 0,
    onSome: (at) => Math.floor((at.getTime() - 1) / 1000),
  })

  if (seconds <= 0) {
    return false
  }

  yield* fs.copyFile(repository.index, scratch.index)

  yield* snapshotGit(repository.cwd, [...indexConfig, 'read-tree', '--reset', 'HEAD'], {
    env: scratch.environment,
  })

  yield* fs.utimes(scratch.index, seconds, seconds)

  return yield* clearFlags(repository, scratch)
})

const readHeadIndex = Effect.fnUntraced(function* (
  { cwd, sparse }: SnapshotRepository,
  scratch: Scratch,
) {
  const fs = yield* FileSystem.FileSystem

  if (sparse) {
    const cone = yield* snapshotGitText(cwd, ['config', '--bool', 'core.sparseCheckoutCone'], {
      allowFailure: true,
    })

    if (cone !== 'true') {
      return yield* new SnapshotUnsupported({
        message: 'Cannot rebuild the index of a sparse checkout without cone mode.',
      })
    }
  }

  yield* fs.remove(scratch.index, { force: true })

  yield* snapshotGit(
    cwd,
    sparse
      ? [...indexConfig, '-c', 'index.sparse=true', 'read-tree', '--reset', 'HEAD']
      : [...indexConfig, 'read-tree', 'HEAD'],
    { env: scratch.environment },
  )
})

export const buildIndex = Effect.fnUntraced(function* (
  repository: SnapshotRepository,
  scratch: Scratch,
) {
  if (repository.head === undefined) {
    return
  }

  const copied = yield* copyUserIndex(repository, scratch).pipe(Effect.orElseSucceed(() => false))

  if (!copied) {
    yield* readHeadIndex(repository, scratch)
  }
})
