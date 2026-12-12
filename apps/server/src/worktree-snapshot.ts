import { dirname, isAbsolute, join } from 'node:path'

import type { FileSystem } from 'effect'
import { ByteSize, Data, Effect, Equal, Option, Stream } from 'effect'

import { inspectWorktree } from './git-checkout.ts'
import type { WorktreeInspection } from './git-checkout.ts'

class UnverifiedWorktree extends Data.TaggedError('UnverifiedWorktree') {}

const maxFiles = 4096
const maxBytes = ByteSize.mebibytes(128)

const changedPaths = (status: string) =>
  Effect.gen(function* () {
    const paths = new Set<string>()

    for (const entry of status.split('\0')) {
      if (!entry) {
        continue
      }

      const path = entry.slice(3)

      if (
        entry[2] !== ' ' ||
        !path ||
        isAbsolute(path) ||
        path.split('/').includes('..') ||
        path.includes('�')
      ) {
        return yield* new UnverifiedWorktree()
      }

      paths.add(path)

      if (paths.size > maxFiles) {
        return yield* new UnverifiedWorktree()
      }
    }

    return [...paths]
  })

const fileState = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, path: string) {
  const info = yield* fs.lstat(path).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === 'NotFound',
      () => Effect.succeed(undefined),
    ),
  )

  if (info === undefined) {
    return null
  }

  if ((yield* fs.realPath(dirname(path))) !== dirname(path)) {
    return yield* new UnverifiedWorktree()
  }

  if (info.type !== 'File' && info.type !== 'SymbolicLink') {
    return yield* new UnverifiedWorktree()
  }

  return {
    mode: info.mode,
    ino: info.ino,
    size: info.size,
    mtime: info.mtime,
    link: info.type === 'SymbolicLink' ? yield* fs.readLink(path) : null,
  }
})

const fileDigest = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: string,
  size: bigint,
) {
  const hash = new Bun.CryptoHasher('sha256')
  let bytes = 0n

  yield* Stream.runForEach(fs.stream(path, { bytesToRead: size }), (chunk) =>
    Effect.sync(() => {
      bytes += BigInt(chunk.length)

      hash.update(chunk)
    }),
  )

  if (bytes !== size) {
    return yield* new UnverifiedWorktree()
  }

  return hash.digest('hex')
})

const hashChanges = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  real: string,
  paths: ReadonlyArray<string>,
  hash: Bun.CryptoHasher,
) {
  const states = new Map<string, Effect.Success<ReturnType<typeof fileState>>>()
  let bytes = 0n

  for (const path of paths) {
    const file = join(real, path)
    const state = yield* fileState(fs, file)

    states.set(file, state)

    if (state === null) {
      hash.update(JSON.stringify([path, null]))

      continue
    }

    bytes += state.size

    if (bytes > maxBytes) {
      return yield* new UnverifiedWorktree()
    }

    const content = state.link ?? (yield* fileDigest(fs, file, state.size))

    hash.update(JSON.stringify([path, state.mode, content]))
  }

  for (const [file, state] of states) {
    if (!Equal.equals(state, yield* fileState(fs, file))) {
      return yield* new UnverifiedWorktree()
    }
  }
})

export const worktreeSnapshot = Effect.fn('Worktree.snapshot')(function* (
  fs: FileSystem.FileSystem,
  project: string,
  real: string,
  inspection: Extract<WorktreeInspection, { _tag: 'Inspected' }>,
) {
  const directory = yield* fs.stat(real)
  const paths = yield* changedPaths(inspection.status)
  const inode = yield* Effect.fromOption(directory.ino)
  const hash = new Bun.CryptoHasher('sha256')

  hash.update(JSON.stringify([real, String(directory.dev), String(inode), inspection]))

  yield* hashChanges(fs, real, paths, hash)

  if (paths.length > 0 && !Equal.equals(inspection, yield* inspectWorktree(project, real))) {
    return yield* new UnverifiedWorktree()
  }

  if ((yield* fs.realPath(real)) !== real) {
    return yield* new UnverifiedWorktree()
  }

  const current = yield* fs.lstat(real)

  if (current.dev !== directory.dev || !Option.contains(current.ino, inode)) {
    return yield* new UnverifiedWorktree()
  }

  const preview = paths.slice(0, 5)

  return {
    revision: hash.digest('hex'),
    changes:
      paths.length === 0
        ? Option.none()
        : Option.some({ paths: preview, remaining: paths.length - preview.length }),
  }
})
