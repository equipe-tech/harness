import { Effect, FileSystem, Option } from 'effect'

import { indexConfig, snapshotGit, StaleSnapshotIndex } from './run-snapshot-git.ts'
import { noLongerStaged, respelled } from './run-snapshot-index-paths.ts'
import { savedIndex } from './run-snapshot-index.ts'
import type { IndexLocation } from './run-snapshot-index.ts'
import type { Scratch } from './run-snapshot-objects.ts'
import type { SnapshotRepository } from './run-snapshot-repository.ts'

const listingLimit = 64 * 1024 * 1024
const listingPart = 20_000

type Entry = {
  readonly path: string
  readonly oldMode: string
  readonly newMode: string
  readonly oldOid: string
  readonly newOid: string
}

const listedEntries = (listing: string) => {
  const fields = listing.split('\0')
  const entries: Array<Entry> = []

  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [oldMode = '', newMode = '', oldOid = '', newOid = ''] = (fields[index] ?? '')
      .slice(1)
      .split(' ')

    entries.push({ path: fields[index + 1] ?? '', oldMode, newMode, oldOid, newOid })
  }

  return entries
}

const absent = '000000'
const gitlink = '160000'

const followsHead = ({ path, oldMode, newMode }: Entry, prefix: string) =>
  !path.startsWith(prefix) || oldMode === absent || oldMode === gitlink || newMode === gitlink

const headEntry = ({ path, newMode, oldOid, newOid }: Entry) =>
  newMode === absent ? `0 ${oldOid}\t${path}` : `${newMode} ${newOid}\t${path}`

const objectsPresent = Effect.fnUntraced(function* (root: string, oids: ReadonlySet<string>) {
  if (oids.size === 0) {
    return true
  }

  const { stdout } = yield* snapshotGit(
    root,
    ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
    { input: `${[...oids].join('\n')}\n` },
  )

  const present = new Set(stdout.split('\n'))

  return [...oids].every((oid) => present.has(`${oid} blob`))
})

const indexSeconds = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  const { mtime } = yield* fs.stat(path)

  return Option.match(mtime, { onNone: () => 0, onSome: (at) => Math.floor(at.getTime() / 1000) })
})

export const updateIndex = Effect.fnUntraced(function* (
  cwd: string,
  scratch: Scratch,
  entries: ReadonlyArray<string>,
  encoding: 'utf8' | 'latin1' = 'utf8',
) {
  const fs = yield* FileSystem.FileSystem
  const seconds = yield* indexSeconds(scratch.index)

  yield* snapshotGit(
    cwd,
    [...indexConfig, '-c', 'index.sparse=false', 'update-index', '-z', '--index-info'],
    { input: `${entries.join('\0')}\0`, env: scratch.environment, encoding },
  )

  if (seconds > 0) {
    yield* fs.utimes(scratch.index, seconds, seconds)
  }
})

const reconcile = Effect.fnUntraced(function* (
  repository: SnapshotRepository,
  scratch: Scratch,
  entries: ReadonlyArray<Entry>,
) {
  const fromHead = entries.filter((entry) => followsHead(entry, repository.prefix))
  const captured = entries.filter((entry) => !followsHead(entry, repository.prefix))
  const untracked = captured.filter(({ newMode }) => newMode === absent)
  const paths = untracked.map(({ path }) => path)
  const dropped = paths.length === 0 ? new Set() : yield* noLongerStaged(repository, paths)
  const renamed = paths.length === 0 ? new Set() : yield* respelled(repository, paths)

  if (dropped === undefined) {
    return yield* new StaleSnapshotIndex()
  }

  const leaves = ({ path, newMode }: Entry) =>
    newMode === absent && (dropped.has(path) || renamed.has(path))

  const kept = new Set(captured.flatMap((entry) => (leaves(entry) ? [] : [entry.oldOid])))

  if (!(yield* objectsPresent(repository.root, kept))) {
    return yield* new StaleSnapshotIndex()
  }

  const updates = [...fromHead, ...captured.filter(leaves)].map(headEntry)

  if (updates.length > 0) {
    yield* updateIndex(repository.root, scratch, updates)
  }
})

export const claimIndex = Effect.fnUntraced(
  function* (
    repository: SnapshotRepository,
    scratch: Scratch,
    location: IndexLocation,
    fingerprint: string,
  ) {
    const fs = yield* FileSystem.FileSystem
    const saved = yield* savedIndex(location, fingerprint)

    if (saved === undefined || repository.head === undefined) {
      return undefined
    }

    yield* fs.link(saved.path, scratch.index)

    const { stdout } = yield* snapshotGit(
      repository.root,
      [
        'diff-tree',
        '-r',
        '-z',
        '--raw',
        '--no-abbrev',
        '--no-renames',
        saved.tree,
        repository.head,
      ],
      { limit: listingLimit },
    )

    if (stdout.includes('�')) {
      return yield* new StaleSnapshotIndex()
    }

    const entries = listedEntries(stdout)

    for (let from = 0; from < entries.length; from += listingPart) {
      yield* reconcile(repository, scratch, entries.slice(from, from + listingPart))
    }

    return saved.tree
  },
  (effect, _repository, scratch) =>
    effect.pipe(
      Effect.catch(() =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem

          yield* fs.remove(scratch.index, { force: true })

          return undefined
        }),
      ),
    ),
)
