import { dirname, isAbsolute, join, resolve } from 'node:path'

import { Clock, Effect, FileSystem, Option } from 'effect'

import { snapshotGit, SnapshotStorageFailure, SnapshotTooLarge } from './run-snapshot-git.ts'

const objectsPrefix = 'tmp_objdir-harness-snapshot-'
const indexPrefix = 'harness-snapshot-index-t'
const staleAfter = 60 * 60 * 1000
const newObjectsLimit = 256 * 1024 * 1024

const storageFailure = (cause: unknown) => new SnapshotStorageFailure({ cause })

const olderThanAnHour = Effect.fnUntraced(function* (path: string, now: number) {
  const fs = yield* FileSystem.FileSystem
  const { mtime } = yield* fs.lstat(path)

  return Option.exists(mtime, (at) => now - at.getTime() > staleAfter)
})

const abandoned = Effect.fnUntraced(function* (path: string, recursive: boolean, now: number) {
  const fs = yield* FileSystem.FileSystem
  const inside = recursive ? yield* fs.readDirectory(path, { recursive: true }) : []
  const paths = [path, ...inside.map((entry) => join(path, entry))]

  const old = yield* Effect.forEach(paths, (entry) => olderThanAnHour(entry, now), {
    concurrency: 16,
  })

  return !old.includes(false)
})

const swept = new Map<string, number>()

const reclaimScratch = Effect.fnUntraced(
  function* (common: string) {
    const fs = yield* FileSystem.FileSystem
    const now = yield* Clock.currentTimeMillis

    if (now - (swept.get(common) ?? 0) < staleAfter) {
      return
    }

    swept.set(common, now)

    for (const [directory, prefix, recursive] of [
      [join(common, 'objects'), objectsPrefix, true],
      [common, indexPrefix, false],
    ] as const) {
      const names = yield* fs.readDirectory(directory)

      for (const name of names.filter((entry) => entry.startsWith(prefix))) {
        const path = join(directory, name)

        if (yield* abandoned(path, recursive, now).pipe(Effect.orElseSucceed(() => false))) {
          yield* fs.remove(path, { recursive, force: true }).pipe(Effect.ignore)
        }
      }
    }
  },
  (effect) => Effect.ignore(effect),
)

const quotedPath = (path: string) =>
  `"${path.replaceAll(/["\\]/gu, (character) => `\\${character}`)}"`

export const makeScratch = Effect.fnUntraced(function* (common: string) {
  const fs = yield* FileSystem.FileSystem

  yield* reclaimScratch(common)

  const shared = join(common, 'objects')
  const now = yield* Clock.currentTimeMillis
  const index = join(common, `${indexPrefix}${now}-${crypto.randomUUID()}`)
  const kept = `${index}.keep`

  const objects = yield* Effect.acquireRelease(
    fs
      .makeTempDirectory({ directory: shared, prefix: objectsPrefix })
      .pipe(Effect.mapError(storageFailure)),
    (directory) => fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore),
  )

  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      [index, `${index}.lock`, kept],
      (path) => fs.remove(path, { force: true }).pipe(Effect.ignore),
      { discard: true },
    ),
  )

  return {
    common,
    shared,
    index,
    kept,
    objects,
    lfs: join(objects, 'lfs'),
    environment: {
      GIT_INDEX_FILE: index,
      GIT_OBJECT_DIRECTORY: objects,
      GIT_QUARANTINE_PATH: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: quotedPath(shared),
    },
  }
})

export type Scratch = Effect.Success<ReturnType<typeof makeScratch>>

const objectDirectory = /^(?:pack|[0-9a-f]{2})$/u
const looseObject = /^(?:[0-9a-f]{38}|[0-9a-f]{62})$/u
const packFile = /^(pack-(?:[0-9a-f]{40}|[0-9a-f]{64}))\.pack$/u

const objectDirectories = Effect.fnUntraced(function* ({ objects }: Scratch) {
  const fs = yield* FileSystem.FileSystem

  return (yield* fs.readDirectory(objects)).filter((name) => objectDirectory.test(name))
})

const newObjectBytes = Effect.fnUntraced(function* (scratch: Scratch) {
  const fs = yield* FileSystem.FileSystem
  let bytes = 0

  for (const directory of yield* objectDirectories(scratch)) {
    const source = join(scratch.objects, directory)

    const sizes = yield* Effect.forEach(
      yield* fs.readDirectory(source),
      (name) => fs.lstat(join(source, name)),
      { concurrency: 16 },
    )

    for (const { type, size } of sizes) {
      bytes += type === 'File' ? Number(size) : 0
    }
  }

  return bytes
})

export const checkNewObjects = Effect.fnUntraced(function* (
  scratch: Scratch,
  limit = newObjectsLimit,
) {
  const bytes = yield* newObjectBytes(scratch).pipe(Effect.mapError(storageFailure))

  if (bytes > limit) {
    return yield* new SnapshotTooLarge({ bytes })
  }
})

const linkObject = Effect.fnUntraced(function* (from: string, to: string) {
  const fs = yield* FileSystem.FileSystem

  yield* fs.link(from, to).pipe(
    Effect.catchIf(
      ({ reason }) => reason._tag === 'PermissionDenied' || reason._tag === 'Unknown',
      () => Effect.flatMap(fs.exists(to), (exists) => (exists ? Effect.void : fs.rename(from, to))),
    ),
    Effect.catchIf(
      ({ reason }) => reason._tag === 'AlreadyExists',
      () => Effect.void,
    ),
  )
})

const ensureObjectDirectory = Effect.fnUntraced(function* (source: string, destination: string) {
  const fs = yield* FileSystem.FileSystem

  if (yield* fs.exists(destination)) {
    return
  }

  yield* fs.makeDirectory(destination).pipe(
    Effect.andThen(
      Effect.flatMap(fs.stat(source), ({ mode }) => fs.chmod(destination, mode & 0o7777)),
    ),
    Effect.catchIf(
      ({ reason }) => reason._tag === 'AlreadyExists',
      () => Effect.void,
    ),
    Effect.uninterruptible,
  )
})

const packExtensions = ['.keep', '.promisor', '.rev', '.idx', '.pack']

const publishDirectory = Effect.fnUntraced(function* (scratch: Scratch, directory: string) {
  const fs = yield* FileSystem.FileSystem
  const source = join(scratch.objects, directory)
  const destination = join(scratch.shared, directory)

  yield* ensureObjectDirectory(source, destination)

  const names = yield* fs.readDirectory(source)
  const link = (name: string) => linkObject(join(source, name), join(destination, name))

  if (directory !== 'pack') {
    yield* Effect.forEach(
      names.filter((name) => looseObject.test(name)),
      link,
      { discard: true },
    )

    return
  }

  for (const name of names) {
    const base = packFile.exec(name)?.[1]

    if (base !== undefined && names.includes(`${base}.idx`)) {
      yield* Effect.forEach(
        packExtensions.flatMap((extension) =>
          names.includes(base + extension) ? [base + extension] : [],
        ),
        link,
        { discard: true },
      ).pipe(Effect.uninterruptible)
    }
  }
})

export const publishObjects = Effect.fnUntraced(function* (scratch: Scratch) {
  yield* Effect.forEach(
    yield* objectDirectories(scratch),
    (directory) => publishDirectory(scratch, directory),
    { concurrency: 16, discard: true },
  )
}, Effect.mapError(storageFailure))

const lfsObject = /^[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{64}$/u

const publishLfsObject = Effect.fnUntraced(function* (from: string, to: string) {
  const fs = yield* FileSystem.FileSystem

  if (yield* fs.exists(to)) {
    return
  }

  yield* fs.makeDirectory(dirname(to), { recursive: true })

  const partial = `${to}.${crypto.randomUUID()}`

  yield* fs
    .rename(from, to)
    .pipe(
      Effect.catch(() =>
        fs
          .copyFile(from, partial)
          .pipe(
            Effect.andThen(fs.rename(partial, to)),
            Effect.ensuring(fs.remove(partial, { force: true }).pipe(Effect.ignore)),
          ),
      ),
    )
})

export const publishLfsObjects = Effect.fnUntraced(function* (cwd: string, scratch: Scratch) {
  const fs = yield* FileSystem.FileSystem
  const source = join(scratch.lfs, 'objects')

  const listed = yield* fs.readDirectory(source, { recursive: true }).pipe(
    Effect.catchIf(
      ({ reason }) => reason._tag === 'NotFound',
      () => Effect.succeed([]),
    ),
    Effect.mapError(storageFailure),
  )

  const objects = listed.filter((entry) => lfsObject.test(entry))

  if (objects.length === 0) {
    return
  }

  const { stdout } = yield* snapshotGit(cwd, ['config', '--null', '--get', 'lfs.storage'], {
    allowFailure: true,
  })

  const configured = stdout.split('\0', 1)[0] || 'lfs'
  const storage = isAbsolute(configured) ? configured : resolve(scratch.common, configured)

  yield* Effect.forEach(
    objects,
    (entry) => publishLfsObject(join(source, entry), join(storage, 'objects', entry)),
    { concurrency: 16, discard: true },
  ).pipe(Effect.mapError(storageFailure))
})
