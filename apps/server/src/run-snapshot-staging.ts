import { join } from 'node:path'

import { Effect, FileSystem } from 'effect'

import {
  configEnabled,
  durableWrite,
  indexConfig,
  listedRecords,
  snapshotGit,
  SnapshotUnsupported,
  StaleSnapshotIndex,
} from './run-snapshot-git.ts'
import type { SnapshotGitFailure } from './run-snapshot-git.ts'
import { updateIndex } from './run-snapshot-index-claim.ts'
import type { Scratch } from './run-snapshot-objects.ts'
import type { SnapshotRepository } from './run-snapshot-repository.ts'

const listingLimit = 128 * 1024 * 1024
const recoveryCandidates = 64
const recoveryTimeout = '5 seconds'

const stagedDiff = (cwd: string, filter: string) =>
  snapshotGit(
    cwd,
    [
      '-c',
      'diff.relative=false',
      'diff',
      '--cached',
      '--raw',
      '-z',
      '--no-abbrev',
      '--no-renames',
      '--ignore-submodules=none',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--ita-visible-in-index',
      `--diff-filter=${filter}`,
      '--',
      '.',
    ],
    { limit: listingLimit, encoding: 'latin1' },
  ).pipe(Effect.map(({ stdout }) => stagedChanges(stdout)))

const stagedChanges = (listing: string) => {
  const fields = listing.split('\0')

  return fields.flatMap((record, index) => {
    const [, mode = '', before = '', oid = '', status = ''] =
      /^:[0-7]{6} ([0-7]{6}) ([0-9a-f]+) ([0-9a-f]+) ([AD])$/u.exec(record) ?? []

    return status === '' ? [] : [{ status, mode, before, oid, path: fields[index + 1] ?? '' }]
  })
}

const ignoredEntries = (cwd: string) =>
  snapshotGit(
    cwd,
    ['ls-files', '--cached', '--ignored', '--exclude-standard', '--full-name', '-z', '--', '.'],
    { limit: listingLimit, encoding: 'latin1' },
  ).pipe(Effect.map(({ stdout }) => new Set(listedRecords(stdout))))

const folded = (path: string) => path.replaceAll(/[A-Z]/gu, (character) => character.toLowerCase())

export const addStagedOnly = Effect.fnUntraced(function* (
  { cwd, config, ignored }: SnapshotRepository,
  scratch: Scratch,
) {
  const ignoreCase = configEnabled(config, 'core.ignorecase')
  const changes = yield* stagedDiff(cwd, ignoreCase ? 'AD' : 'A')
  const added = changes.filter(({ status }) => status === 'A')

  if (added.length === 0) {
    return
  }

  const wanted = ignored ? undefined : yield* ignoredEntries(cwd)
  const seeded = added.filter(({ path }) => wanted === undefined || wanted.has(path))

  if (seeded.length === 0) {
    return
  }

  const names = new Set(seeded.map(({ path }) => folded(path)))

  const replaced = changes.filter(({ status, path }) => status === 'D' && names.has(folded(path)))

  yield* updateIndex(
    cwd,
    scratch,
    [
      ...replaced.map(({ before, path }) => `0 ${before}\t${path}`),
      ...seeded.map(({ mode, oid, path }) => `${mode} ${oid}\t${path}`),
    ],
    'latin1',
  )
})

export const requireTracked = Effect.fnUntraced(function* (
  { cwd, ignored }: SnapshotRepository,
  scratch: Scratch,
) {
  if (!ignored) {
    return
  }

  const { stdout } = yield* snapshotGit(
    cwd,
    [...indexConfig, 'ls-files', '--cached', '-z', '--', '.'],
    { env: scratch.environment, limit: listingLimit },
  )

  if (stdout === '') {
    return yield* new SnapshotUnsupported({ message: 'The folder is ignored by its repository.' })
  }
})

const addFiles = (
  { cwd, sparse, ignored }: SnapshotRepository,
  scratch: Scratch,
  timeout: number | undefined,
  recovery?: ReadonlyArray<string>,
) =>
  snapshotGit(
    cwd,
    [
      ...indexConfig,
      ...durableWrite,
      '-c',
      'core.safecrlf=false',
      'add',
      ...(recovery ? ['--ignore-errors'] : []),
      ...(sparse ? ['--sparse'] : []),
      ignored ? '-u' : '-A',
      '--',
      '.',
      ...(recovery ?? []),
    ],
    {
      env: scratch.environment,
      ...(timeout !== undefined && { timeout }),
    },
  )

const withoutCommit = Effect.fnUntraced(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem

  if (!(yield* fs.exists(join(folder, '.git')))) {
    return false
  }

  const { code } = yield* snapshotGit(folder, ['rev-parse', '--verify', '--quiet', 'HEAD'], {
    allowFailure: true,
  })

  return code !== 0
})

const recoverStaging = Effect.fnUntraced(function* (
  repository: SnapshotRepository,
  scratch: Scratch,
  timeout: number | undefined,
  failure: SnapshotGitFailure,
) {
  const { stdout } = yield* snapshotGit(
    repository.cwd,
    ['ls-files', '--others', '--exclude-standard', '-z', '--', '.'],
    { env: scratch.environment, limit: listingLimit },
  )

  const folders = listedRecords(stdout).filter((path) => path.endsWith('/'))

  if (folders.length > recoveryCandidates) {
    return yield* failure
  }

  const empty = yield* Effect.filter(folders, (path) => withoutCommit(join(repository.cwd, path)))

  yield* addFiles(
    repository,
    scratch,
    timeout,
    empty.map((path) => `:(exclude,literal)${path}`),
  ).pipe(
    Effect.catchIf(
      (error) => error._tag === 'SnapshotGitFailure' && error.code === 1,
      () => Effect.void,
    ),
  )
})

export const restageFiles = (repository: SnapshotRepository, scratch: Scratch) =>
  addFiles(repository, scratch, undefined).pipe(
    Effect.catchTag('SnapshotGitFailure', () => Effect.fail(new StaleSnapshotIndex())),
    Effect.asVoid,
  )

export const stageFiles = (
  repository: SnapshotRepository,
  scratch: Scratch,
  timeout: number | undefined,
) =>
  addFiles(repository, scratch, timeout).pipe(
    Effect.asVoid,
    Effect.catchTag('SnapshotGitFailure', (failure) =>
      recoverStaging(repository, scratch, timeout, failure).pipe(
        Effect.timeoutOrElse({
          duration: timeout ?? recoveryTimeout,
          orElse: () => Effect.fail(failure),
        }),
      ),
    ),
  )
