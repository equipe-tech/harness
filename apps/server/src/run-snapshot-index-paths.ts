import { join } from 'node:path'

import { Effect, FileSystem } from 'effect'

import { configEnabled, lastConfigValue, listedRecords, snapshotGit } from './run-snapshot-git.ts'
import type { SnapshotRepository } from './run-snapshot-repository.ts'

const foldersOf = (path: string) => {
  const names = path.split('/')

  return names.slice(1).map((_, index) => names.slice(0, index + 1).join('/'))
}

const foldersAbove = (paths: ReadonlyArray<string>) => new Set(paths.flatMap(foldersOf))

const checkIgnore = (root: string, input: string, options: ReadonlyArray<string>) =>
  snapshotGit(root, ['check-ignore', ...options, '-z', '--stdin'], { input, allowFailure: true })

const ignoredPaths = Effect.fnUntraced(function* (root: string, paths: ReadonlyArray<string>) {
  const matched = yield* checkIgnore(root, paths.map((path) => `./${path}\0`).join(''), [
    '--no-index',
  ])

  const ignored = matched.code === 0 ? yield* checkIgnore(root, matched.stdout, []) : matched

  return ignored.code > 1
    ? undefined
    : new Set(listedRecords(ignored.stdout).map((path) => path.replace(/^\.\//u, '')))
})

export const noLongerStaged = Effect.fnUntraced(function* (
  { root }: SnapshotRepository,
  paths: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem
  const ignored = yield* ignoredPaths(root, paths)

  if (ignored === undefined) {
    return undefined
  }

  const repositories = new Set(
    yield* Effect.filter(foldersAbove(paths), (folder) => fs.exists(join(root, folder, '.git')), {
      concurrency: 64,
    }),
  )

  return new Set(
    paths.filter(
      (path) => ignored.has(path) || foldersOf(path).some((folder) => repositories.has(folder)),
    ),
  )
})

const trackedFolders = Effect.fnUntraced(function* (
  { root, head }: SnapshotRepository,
  folders: ReadonlySet<string>,
) {
  const { code, stdout } = yield* snapshotGit(
    root,
    ['ls-tree', '-d', '--name-only', '-z', head ?? 'HEAD', '--', ...folders],
    { env: { GIT_LITERAL_PATHSPECS: '1' }, allowFailure: true },
  )

  return new Set(
    code === 0 ? listedRecords(stdout).flatMap((folder) => [folder, ...foldersOf(folder)]) : [],
  )
})

export const respelled = Effect.fnUntraced(function* (
  repository: SnapshotRepository,
  paths: ReadonlyArray<string>,
) {
  const { root, config } = repository
  const fs = yield* FileSystem.FileSystem
  const ignoresCase = configEnabled(config, 'core.ignorecase')

  if (!ignoresCase && lastConfigValue(config, 'core.precomposeunicode') === undefined) {
    return new Set<string>()
  }

  const normalize = configEnabled(config, 'core.precomposeunicode')
    ? (name: string) => name.normalize('NFC')
    : (name: string) => name

  const listings = new Map<string, ReadonlySet<string>>()

  yield* Effect.forEach(
    new Set(['', ...foldersAbove(paths)]),
    (folder) =>
      fs.readDirectory(join(root, folder)).pipe(
        Effect.map((names) => listings.set(folder, new Set(names.map(normalize)))),
        Effect.ignore,
      ),
    { concurrency: 64, discard: true },
  )

  const misspelled = (path: string) => {
    const split = path.lastIndexOf('/')
    const folder = split === -1 ? '' : path.slice(0, split)

    return !listings.get(folder)?.has(normalize(path.slice(split + 1)))
  }

  const suspects = paths.filter((path) => misspelled(path) || foldersOf(path).some(misspelled))
  const folders = new Set(suspects.flatMap(foldersOf).filter(misspelled))

  if (folders.size === 0 || !ignoresCase) {
    return new Set(suspects)
  }

  const tracked = yield* trackedFolders(repository, folders)

  return new Set(
    suspects.filter(
      (path) =>
        misspelled(path) ||
        foldersOf(path).some((folder) => misspelled(folder) && !tracked.has(folder)),
    ),
  )
})
