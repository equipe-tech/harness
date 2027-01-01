import { basename, dirname, join } from 'node:path'

import { Data, Effect, FileSystem, Option } from 'effect'

import { optionalInfo } from './optional-path.ts'
import { inspectUserFile } from './private-file.ts'
import { serviceChanged } from './service-manager.ts'

class ExistingInstallation extends Data.TaggedError('ExistingInstallation') {}

const sameFile = (original: FileSystem.File.Info, current: FileSystem.File.Info | undefined) =>
  current !== undefined &&
  current.dev === original.dev &&
  Option.isSome(original.ino) &&
  Option.contains(current.ino, original.ino.value)

const databaseSidecars = Effect.fnUntraced(function* (database: string, locked: boolean) {
  const fs = yield* FileSystem.FileSystem
  const name = basename(database)
  const names = yield* fs.readDirectory(dirname(database))
  const lock = `${name}.service-lock`

  return names.some(
    (entry) =>
      (entry.startsWith(`${name}.`) || entry.startsWith(`${name}-`)) &&
      entry !== lock &&
      !(locked && entry === `${lock}-journal`),
  )
})

const executableFile = Effect.fnUntraced(function* (executable: string) {
  const info = yield* inspectUserFile(executable, false)

  if (!info || (info.mode & 0o100) === 0 || !Option.contains(info.nlink, 1n)) {
    return yield* serviceChanged()
  }

  return info
})

export const checkFreshDatabase = Effect.fnUntraced(function* (database: string) {
  if (yield* inspectUserFile(database, true)) {
    return yield* new ExistingInstallation()
  }

  const lock = yield* inspectUserFile(`${database}.service-lock`, false)

  if ((lock && !Option.contains(lock.nlink, 1n)) || (yield* databaseSidecars(database, false))) {
    return yield* new ExistingInstallation()
  }
})

const claimDatabase = Effect.fnUntraced(function* (database: string) {
  const fs = yield* FileSystem.FileSystem

  if (yield* inspectUserFile(database, false)) {
    return yield* new ExistingInstallation()
  }

  const file = yield* fs.open(database, { flag: 'wx', noFollow: true, mode: 0o600 })
  const original = yield* file.stat

  const inspect = Effect.gen(function* () {
    const current = yield* inspectUserFile(database, false)

    if (!current || !sameFile(original, current) || !Option.contains(current.nlink, 1n)) {
      return yield* serviceChanged()
    }

    return current
  })

  const untouched = Effect.gen(function* () {
    if (Number((yield* inspect).size) !== 0 || (yield* databaseSidecars(database, true))) {
      return yield* new ExistingInstallation()
    }
  })

  return { inspect, untouched, discard: Effect.andThen(untouched, fs.remove(database)) }
})

export const provisionFiles = Effect.fnUntraced(function* (
  database: string,
  executable: string,
  binary: FileSystem.File.Info,
  file: string,
  content: string,
) {
  const fs = yield* FileSystem.FileSystem
  const directory = dirname(file)
  const wants = join(directory, 'default.target.wants', basename(file))

  const absent = Effect.gen(function* () {
    if (
      !sameFile(binary, yield* executableFile(executable)) ||
      (yield* inspectUserFile(file, true)) ||
      (yield* inspectUserFile(wants, true)) ||
      (yield* optionalInfo(fs, `${file}.d`))
    ) {
      return yield* new ExistingInstallation()
    }
  })

  yield* absent

  const staging = yield* fs.makeTempDirectoryScoped({ directory })
  const wantsDirectory = yield* fs.lstat(dirname(wants))
  const draft = join(staging, 'unit')

  yield* fs.writeFileString(draft, content, { flag: 'wx', mode: 0o600 })

  const unitInfo = yield* fs.lstat(draft)

  let claim: Effect.Success<ReturnType<typeof claimDatabase>> | undefined
  let installed = false
  let linkInfo: FileSystem.File.Info | undefined

  const install = Effect.gen(function* () {
    yield* absent

    claim = yield* claimDatabase(database)

    yield* claim.untouched

    yield* fs.link(draft, file)

    installed = true

    yield* fs.symlink(file, wants)

    linkInfo = yield* fs.lstat(wants)
  }).pipe(Effect.uninterruptible)

  const checkUnit = Effect.gen(function* () {
    if (
      !sameFile(unitInfo, yield* inspectUserFile(file, false)) ||
      (yield* fs.readFileString(file)) !== content
    ) {
      return yield* serviceChanged()
    }
  })

  const checkLink = Effect.gen(function* () {
    if (
      !linkInfo ||
      !sameFile(wantsDirectory, yield* fs.lstat(dirname(wants))) ||
      !sameFile(linkInfo, yield* fs.lstat(wants)) ||
      (yield* fs.readLink(wants)) !== file
    ) {
      return yield* serviceChanged()
    }
  })

  const verify = Effect.fnUntraced(function* (beforeLaunch: boolean) {
    if (!claim || !sameFile(binary, yield* executableFile(executable))) {
      return yield* serviceChanged()
    }

    yield* checkUnit

    yield* checkLink

    yield* beforeLaunch ? claim.untouched : claim.inspect
  })

  const remove = Effect.gen(function* () {
    if (installed) {
      yield* checkUnit
    }

    if (linkInfo) {
      yield* checkLink

      yield* fs.remove(wants)
    }

    if (installed) {
      yield* checkUnit

      yield* fs.remove(file)
    }

    return installed
  })

  const discardEmptyDatabase = Effect.suspend(() =>
    claim ? claim.discard : Effect.fail(new ExistingInstallation()),
  )

  return { absent, install, verify, remove, discardEmptyDatabase }
})
