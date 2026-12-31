import { Effect } from 'effect'
import type { FileSystem } from 'effect'

import { isOid } from './checkout-repair-path.ts'
import {
  backupFiles,
  digest,
  ordinaryPath,
  requireMatch,
  UnverifiedBackup,
} from './worktree-backup-files.ts'
import { backupRepository } from './worktree-backup-repository.ts'

type Repository = Effect.Success<ReturnType<typeof backupRepository>>

const namespace = (path: string) => `refs/harness/snapshots/${digest(path)}/`

export const backupRef = (path: string, head: string) =>
  head.startsWith(namespace(path)) ? head : null

type Changes = ReadonlyMap<string, string>

const entryValue = (mode: string, oid: string) => (mode === '000000' ? 'deleted' : mode + ' ' + oid)

const fileStep = (name: string, row: RegExpExecArray) => {
  const [, before = '', after = '', oldBlob = '', newBlob = ''] = row

  return { name, from: entryValue(before, oldBlob), to: entryValue(after, newBlob) }
}

const treeSteps = Effect.fnUntraced(function* (
  repo: Repository,
  real: string,
  head: string,
  tree: string,
) {
  const diff = yield* repo.run(
    'diff-tree',
    '--no-commit-id',
    '--no-renames',
    '--no-abbrev',
    '--raw',
    '-r',
    '-z',
    head,
    tree,
    '--',
  )

  const fields = diff.split('\0')
  const files = []

  for (let offset = 0; offset < fields.length - 1; offset += 2) {
    const row =
      /^:(100644|100755|000000) (100644|100755|000000) ([a-f0-9]+) ([a-f0-9]+) [AMD]$/u.exec(
        fields[offset] ?? '',
      )

    const name = fields[offset + 1] ?? ''

    if (!row || !ordinaryPath(real, name) || files.length >= 4096) {
      return yield* new UnverifiedBackup()
    }

    files.push(fileStep(name, row))
  }

  yield* requireMatch(files.length > 0)

  return files
})

type Steps = Effect.Success<ReturnType<typeof treeSteps>>

const matches = (files: Steps, changes: Changes) =>
  files.length === changes.size && files.every(({ name, to }) => changes.get(name) === to)

type Backup = {
  readonly real: string
  readonly head: string
  readonly changes: Changes
}

const resolveBackup = Effect.fnUntraced(function* (repo: Repository, ref: string) {
  yield* repo.privateStore

  const revision = yield* repo.run('rev-list', '--parents', '-1', ref, '--')

  const [commit, parent, extra] = revision.split(' ')

  if (!commit || !parent || extra || !ref.endsWith('/' + commit)) {
    return yield* new UnverifiedBackup()
  }

  return parent
})

export const saveBackup = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: string,
  { real, head, changes }: Backup,
) {
  const repo = yield* backupRepository(fs, real, real, head)
  const index = yield* repo.index

  yield* index('read-tree', head)

  yield* index('add', '-A', '--', '.')

  const tree = yield* index('write-tree')

  const files = yield* treeSteps(repo, real, head, tree)
  const transfer = backupFiles(fs, real, head, repo.directory)

  yield* requireMatch(matches(files, changes))

  const snapshot = yield* transfer.stage(index, files)

  const reverse = files.map(({ name, from, to }) => ({ name, from: to, to: from }))

  yield* index('read-tree', head)

  const staged = yield* transfer.stage(index, reverse)

  const commit = yield* repo.run(
    '-c',
    'user.name=Harness',
    '-c',
    'user.email=harness@localhost',
    'commit-tree',
    tree,
    '-p',
    head,
    '-m',
    'Archived worktree changes',
  )

  const ref = namespace(path) + commit

  yield* repo.run('update-ref', '--no-deref', ref, commit, '')

  const verify = resolveBackup(repo, ref).pipe(
    Effect.flatMap((base) => requireMatch(base === head)),
  )

  yield* verify

  const completed = new Set<string>()

  return {
    ref,
    verify,
    revert: transfer.apply(reverse, staged, ref, false, completed),
    rollback: Effect.suspend(() =>
      transfer.apply(
        files.filter(({ name }) => completed.has(name)),
        snapshot,
        ref,
        true,
      ),
    ),
  }
})

export const backupBase = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  project: string,
  path: string,
  ref: string,
) {
  yield* requireMatch(ref.startsWith(namespace(path)) && isOid(ref.slice(namespace(path).length)))

  const repo = yield* backupRepository(fs, project, path)
  const base = yield* resolveBackup(repo, ref)

  yield* repo.restoreBase(base)

  return base
})

export const restoreBackup = Effect.fnUntraced(function* <E>(
  fs: FileSystem.FileSystem,
  ref: string,
  checkout: Backup,
  read: Effect.Effect<Backup, E>,
) {
  const { real, head, changes } = checkout
  const repo = yield* backupRepository(fs, real, real)

  yield* requireMatch((yield* resolveBackup(repo, ref)) === head)

  const commit = ref.slice(ref.lastIndexOf('/') + 1)
  const files = yield* treeSteps(repo, real, head, commit)
  const names = new Set(files.map(({ name }) => name))

  yield* requireMatch([...changes.keys()].every((name) => names.has(name)))

  const index = yield* repo.index

  yield* index('read-tree', commit)

  const transfer = backupFiles(fs, real, head, repo.directory)
  const staged = yield* transfer.stage(index, files)

  yield* transfer.apply(files, staged, ref, true)

  const restored = yield* read

  yield* requireMatch(restored.real === real && restored.head === head)

  yield* requireMatch(matches(files, restored.changes))

  yield* requireMatch((yield* resolveBackup(repo, ref)) === head)
}, Effect.scoped)
