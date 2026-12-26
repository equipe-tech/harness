import { lstat } from 'node:fs/promises'
import { join } from 'node:path'

import { Effect } from 'effect'

import {
  checkoutRoot,
  diffBase,
  listedFiles,
  untrackedPatches,
  untrackedPaths,
} from './checkout-diff-source.ts'
import type { Comparison } from './checkout-diff-source.ts'
import type { GitRefs } from './checkout-refs.ts'
import { readGitOutput } from './git-read.ts'
import { jsonDigest } from './json-digest.ts'

const fileStamp = (path: string) =>
  Effect.tryPromise(() => lstat(path, { bigint: true })).pipe(
    Effect.map(({ dev, ino, mode, size, mtimeNs, ctimeNs }) =>
      [dev, ino, mode, size, mtimeNs, ctimeNs].join(':'),
    ),
    Effect.orElseSucceed(() => null),
  )

const trackedPaths = (root: string, commit: string, paths: ReadonlyArray<string>) => {
  if (paths.length <= listedFiles) {
    return Effect.succeed(paths)
  }

  const changed = new Set(paths)

  return readGitOutput(root, [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--find-renames',
    '--diff-filter=ACDMRT',
    '--name-only',
    '-z',
    commit,
    '--',
  ]).pipe(
    Effect.map((names) =>
      names
        .split('\0')
        .slice(0, listedFiles)
        .filter((path) => changed.has(path)),
    ),
  )
}

export const checkoutDiffRevision = Effect.fnUntraced(function* (
  cwd: string,
  refs: GitRefs,
  comparison: Comparison,
  head: string,
  status: string,
  worktree: ReadonlyArray<string>,
) {
  const base = yield* diffBase(cwd, refs, comparison, head)
  const root = yield* checkoutRoot(cwd)
  const untracked = yield* untrackedPaths(root)
  const tracked = yield* trackedPaths(root, base.commit, worktree)
  const paths = [...tracked, ...untracked.slice(0, untrackedPatches)]

  const stamps = yield* Effect.forEach(paths, (path) => fileStamp(join(root, path)), {
    concurrency: 8,
  })

  return jsonDigest([root, head, base, status, untracked, tracked, stamps])
})
