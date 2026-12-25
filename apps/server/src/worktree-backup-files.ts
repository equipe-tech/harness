import { dirname, join } from 'node:path'

import { Data, Effect, FileSystem } from 'effect'

import { within } from './checkout-access.ts'
import { requirePrivateDirectory } from './private-file.ts'

export class UnverifiedBackup extends Data.TaggedError('UnverifiedBackup') {}

export const requireMatch = (matches: boolean) =>
  matches ? Effect.void : Effect.fail(new UnverifiedBackup())

const stagePrefix = '.harness-stage-'
const transferPrefix = '.harness-transfer-'

export const isBackupDirectory = (name: string) =>
  /^\.harness-(?:stage-[a-zA-Z0-9]{6}|transfer-[0-9a-f]{64})$/u.test(name)

const maxBytes = 128n * 1024n * 1024n

export const digest = (value: string) => new Bun.CryptoHasher('sha256').update(value).digest('hex')

export const ordinaryPath = (real: string, name: string) =>
  name.length > 0 &&
  !name.includes('�') &&
  !name.split('/').some((part) => ['', '.', '..', '.git'].includes(part)) &&
  within(real, join(real, name))

const changedBlob = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  file: string,
  remaining: bigint,
  hash: 'sha1' | 'sha256',
) {
  const info = yield* fs.lstat(file)

  yield* requireMatch(info.type === 'File' && info.size <= remaining)

  yield* requireMatch((yield* fs.realPath(dirname(file))) === dirname(file))

  const bytes = yield* fs.readFile(file)

  const blob = new Bun.CryptoHasher(hash)
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest('hex')

  yield* requireMatch(BigInt(bytes.length) === info.size)

  const mode = (info.mode & 0o100) === 0 ? '100644' : '100755'

  return { value: mode + ' ' + blob, size: info.size }
})

export const backupChanges = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  real: string,
  head: string,
  status: string,
) {
  const changes = new Map<string, string>()
  let remaining = maxBytes

  for (const entry of status.split('\0').filter(Boolean)) {
    const name = entry.slice(3)
    const file = join(real, name)

    yield* requireMatch(ordinaryPath(real, name) && changes.size < 4096)

    if (entry.startsWith(' D ')) {
      yield* requireMatch(!(yield* present(fs, file)))

      changes.set(name, 'deleted')

      continue
    }

    yield* requireMatch(entry.startsWith(' M ') || entry.startsWith('?? '))

    const blob = yield* changedBlob(fs, file, remaining, head.length === 40 ? 'sha1' : 'sha256')

    remaining -= blob.size

    changes.set(name, blob.value)
  }

  return changes
})

const present = (fs: FileSystem.FileSystem, file: string) =>
  fs.lstat(file).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) => error.reason._tag === 'NotFound',
      () => Effect.succeed(false),
    ),
  )

type FileStep = {
  readonly name: string
  readonly from: string
  readonly to: string
}

const ensureParents = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  real: string,
  name: string,
) {
  let parent = real

  for (const component of name.split('/').slice(0, -1)) {
    parent = join(parent, component)

    if (!(yield* present(fs, parent))) {
      yield* fs.makeDirectory(parent)
    }

    yield* requireMatch((yield* fs.realPath(parent)) === parent)
  }
})

export const backupFiles = (
  fs: FileSystem.FileSystem,
  real: string,
  head: string,
  repository: string,
) => {
  const read = Effect.fnUntraced(function* (file: string) {
    if (!(yield* present(fs, file))) {
      return 'deleted'
    }

    const blob = yield* changedBlob(fs, file, maxBytes, head.length === 40 ? 'sha1' : 'sha256')

    return blob.value
  })

  const stage = Effect.fnUntraced(function* (
    index: (...args: ReadonlyArray<string>) => Effect.Effect<string, UnverifiedBackup>,
    files: ReadonlyArray<FileStep>,
  ) {
    const directory = yield* fs.makeTempDirectoryScoped({
      directory: dirname(real),
      prefix: stagePrefix,
    })

    const names = files.flatMap(({ name, to }) => (to === 'deleted' ? [] : [name]))

    if (names.length) {
      yield* index('checkout-index', '--prefix=' + directory + '/', '--', ...names)
    }

    for (const { name, to } of files) {
      yield* requireMatch((yield* read(join(directory, name))) === to)
    }

    return directory
  })

  const holdingArea = (name: string, ref: string) =>
    join(dirname(real), transferPrefix + digest(JSON.stringify([real, ref, name])))

  const retain = Effect.fnUntraced(function* (name: string, ref: string, hold: string) {
    const original = join(hold, 'original')

    const directory = yield* fs.makeTempDirectory({
      directory: repository,
      prefix: 'original-' + ref.slice(ref.lastIndexOf('/') + 1) + '-',
    })

    yield* ensureParents(fs, directory, name)

    yield* fs.link(original, join(directory, name))

    yield* fs.remove(original)

    yield* fs.remove(hold)
  })

  const resume = Effect.fnUntraced(function* (step: FileStep, ref: string) {
    const { name, from, to } = step
    const hold = holdingArea(name, ref)
    const file = join(real, name)
    const current = yield* read(file)

    if (!(yield* present(fs, hold))) {
      return yield* requireMatch(current === from || current === to)
    }

    yield* requireMatch((yield* fs.realPath(hold)) === hold)

    yield* requirePrivateDirectory(hold).pipe(Effect.provideService(FileSystem.FileSystem, fs))

    const original = join(hold, 'original')
    const saved = yield* read(original)

    if (saved === 'deleted') {
      yield* requireMatch(current === from || current === to)

      return yield* fs.remove(hold)
    }

    yield* requireMatch(saved === from || saved === to)

    if (current === 'deleted') {
      yield* fs.link(original, file)
    } else {
      yield* requireMatch(current === from || current === to)
    }

    yield* requireMatch((yield* read(original)) === saved)

    yield* retain(name, ref, hold)
  })

  const replace = Effect.fnUntraced(function* (
    step: FileStep,
    directory: string,
    ref: string,
    restoring: boolean,
  ) {
    const { name, from, to } = step
    const file = join(real, name)
    const hold = holdingArea(name, ref)
    const original = join(hold, 'original')
    const current = yield* read(file)

    if (restoring && current === to) {
      return
    }

    yield* requireMatch(current === from)

    if (from === 'deleted') {
      return yield* fs.link(join(directory, name), file)
    }

    yield* fs.makeDirectory(hold, { mode: 0o700 })

    yield* fs
      .rename(file, original)
      .pipe(Effect.tapError(() => fs.remove(hold).pipe(Effect.ignore)))

    yield* Effect.gen(function* () {
      yield* requireMatch((yield* read(original)) === from)

      if (to !== 'deleted') {
        yield* fs.link(join(directory, name), file)
      }

      yield* requireMatch((yield* read(file)) === to)

      yield* requireMatch((yield* read(original)) === from)
    }).pipe(
      Effect.tapError(() =>
        fs.link(original, file).pipe(Effect.andThen(retain(name, ref, hold)), Effect.ignore),
      ),
    )

    yield* retain(name, ref, hold)
  })

  const apply = Effect.fnUntraced(function* (
    files: ReadonlyArray<FileStep>,
    directory: string,
    ref: string,
    restoring: boolean,
    completed?: Set<string>,
  ) {
    if (restoring) {
      for (const step of files) {
        yield* ensureParents(fs, real, step.name)

        yield* resume(step, ref)
      }
    }

    for (const step of files) {
      yield* ensureParents(fs, real, step.name)

      yield* replace(step, directory, ref, restoring)

      completed?.add(step.name)
    }
  })

  return { stage, apply }
}
