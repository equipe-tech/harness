import { dirname, join, resolve } from 'node:path'

import { Effect } from 'effect'
import type { FileSystem } from 'effect'

import {
  conflict,
  fileError,
  isOid,
  linkedHead,
  localGit,
  metadata,
  pathInfo,
  reflog,
} from './checkout-repair-path.ts'

const registration = (block: string) => {
  const [location, ...fields] = block.split('\0')

  const field = (key: string) =>
    fields.find((line) => line.startsWith(key + ' '))?.slice(key.length + 1)

  const path = location?.startsWith('worktree ') ? location.slice(9) : undefined

  return {
    path,
    branch: field('branch'),
    prunable: field('prunable') !== undefined || fields.includes('prunable'),
    locked: field('locked') !== undefined || fields.includes('locked'),
  }
}

const staleDirectory = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  common: string,
  path: string,
) {
  const directory = join(common, 'worktrees')
  const names = yield* fs.readDirectory(directory).pipe(Effect.mapError(fileError))

  for (const name of names) {
    const admin = join(directory, name)
    const pointer = join(admin, 'gitdir')

    if ((yield* pathInfo(fs, pointer))?.type !== 'File') {
      continue
    }

    const target = yield* metadata(fs, pointer)

    if (resolve(admin, target) === join(path, '.git')) {
      const shared = yield* metadata(fs, join(admin, 'commondir'))

      if (
        (yield* fs.realPath(admin).pipe(Effect.mapError(fileError))) !== admin ||
        resolve(admin, shared) !== common
      ) {
        return yield* conflict()
      }

      return admin
    }
  }

  return yield* conflict()
})

const movedDirectory = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: string,
  admin: string,
) {
  const root = dirname(path)

  if (!(yield* pathInfo(fs, root))) {
    return null
  }

  const siblings = yield* fs.readDirectoryEntries(root).pipe(Effect.mapError(fileError))

  for (const sibling of siblings) {
    const candidate = join(root, sibling.name)
    const dot = join(candidate, '.git')

    if (sibling.type !== 'Directory' || (yield* pathInfo(fs, dot))?.type !== 'File') {
      continue
    }

    const pointer = yield* metadata(fs, dot)

    if (pointer.startsWith('gitdir: ') && resolve(candidate, pointer.slice(8)) === admin) {
      return candidate
    }
  }

  return null
})

const verifyStale = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  project: string,
  admin: string,
  branch: string,
) {
  if ((yield* metadata(fs, join(admin, 'HEAD'))) !== `ref: ${branch}`) {
    return yield* conflict()
  }

  const entries = yield* fs.readDirectory(admin).pipe(Effect.mapError(fileError))

  if (
    entries.some(
      (name) =>
        name.endsWith('.lock') ||
        ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'].includes(name) ||
        name.startsWith('rebase-') ||
        name === 'sequencer' ||
        name === 'locked',
    )
  ) {
    return yield* conflict()
  }

  const history = yield* reflog(fs, join(admin, 'logs', 'HEAD'))
  const last = history?.trimEnd().split('\n').at(-1)?.split(' ', 3)[1]

  if (!isOid(last) || (yield* pathInfo(fs, join(admin, 'index')))?.type !== 'File') {
    return yield* conflict()
  }

  yield* localGit(
    project,
    [
      `--git-dir=${admin}`,
      'diff-index',
      '--cached',
      '--quiet',
      '--ignore-submodules=none',
      last,
      '--',
    ],
    'WorktreeConflict',
  )
})

const otherCheckout = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  common: string,
  entries: ReadonlyArray<ReturnType<typeof registration>>,
  path: string,
  branch: string | null,
) {
  const others = entries.filter(
    (entry) => entry.path !== path && entry.branch === `refs/heads/${branch}`,
  )

  const [other] = others

  if (!other || branch === null) {
    return null
  }

  if (others.length !== 1 || !other.path || other.prunable) {
    return yield* conflict()
  }

  if (other !== entries[0]) {
    const current = yield* linkedHead(fs, common, other.path)

    if (current.branch !== branch) {
      return yield* conflict()
    }
  }

  return other.path
})

const removable = (target: ReturnType<typeof registration>, ref: string) =>
  target.branch === ref && target.prunable && !target.locked

export const registrations = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  project: string,
  common: string,
  path: string,
  branch: string | null,
) {
  const result = yield* localGit(project, ['worktree', 'list', '--porcelain', '-z'])
  const entries = result.split('\0\0').filter(Boolean).map(registration)
  const ref = branch === null ? null : `refs/heads/${branch}`
  const targets = entries.filter((entry) => entry.path === path)
  const [target] = targets

  if (targets.length > 1 || entries.some((entry) => !entry.path) || target === entries[0]) {
    return yield* conflict()
  }

  const alternate = yield* otherCheckout(fs, common, entries, path, branch)

  if (alternate || !target) {
    return { alternate, stale: null }
  }

  if (!ref || !removable(target, ref)) {
    return yield* conflict()
  }

  const admin = yield* staleDirectory(fs, common, path)
  const moved = yield* movedDirectory(fs, path, admin)

  if (moved) {
    return { alternate: moved, stale: null }
  }

  yield* verifyStale(fs, project, admin, ref)

  return { alternate: null, stale: admin }
})
