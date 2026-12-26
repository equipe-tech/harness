import { platform } from 'node:os'

import { Effect } from 'effect'

import type { readCheckoutSnapshot } from './checkout-changes.ts'
import {
  checkoutRoot,
  diffBase,
  listedFiles,
  rawFiles,
  trackedArguments,
  untrackedPatches,
  untrackedPaths,
  untrackedSlots,
} from './checkout-diff-source.ts'
import type { Comparison, RawFile } from './checkout-diff-source.ts'
import { readGitRefs } from './checkout-refs.ts'
import { readGitOutput } from './git-read.ts'
import { jsonDigest } from './json-digest.ts'
import { checkoutMetadata } from './no-follow-file.ts'

type Snapshot = NonNullable<Effect.Success<ReturnType<typeof readCheckoutSnapshot>>>

const fileStamp = (root: string, path: string) =>
  Effect.gen(function* () {
    const file = yield* checkoutMetadata(root, path)
    const stat = yield* Effect.tryPromise(() => file.stat({ bigint: true }))
    const { dev, ino, mode, size, mtimeNs, ctimeNs } = stat

    if (stat.isDirectory()) {
      const directory =
        platform() === 'darwin' ? `/.vol/${dev}/${ino}` : `/proc/${process.pid}/fd/${file.fd}`

      return yield* readGitOutput(directory, ['rev-parse', '--verify', 'HEAD'])
    }

    return [dev, ino, mode, size, mtimeNs, ctimeNs].join(':')
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => null),
  )

const attributes = (root: string, paths: ReadonlyArray<string>) =>
  paths.length === 0
    ? Effect.succeed('')
    : readGitOutput(
        root,
        [
          'check-attr',
          '-z',
          '--stdin',
          'diff',
          'text',
          'eol',
          'filter',
          'working-tree-encoding',
          'ident',
        ],
        'latin1',
        Buffer.from(`${paths.join('\0')}\0`, 'latin1'),
      )

const trackedFiles = (root: string, commit: string) =>
  readGitOutput(
    root,
    [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--submodule=short',
      ...trackedArguments,
      '--no-abbrev',
      '-z',
      commit,
      '--',
    ],
    'latin1',
  ).pipe(Effect.map(rawFiles))

const unstaged = ({ record, status }: RawFile) =>
  status !== 'D' && /^0+$/u.test(record.split(' ')[3] ?? '')

export const checkoutDiffRevision = (cwd: string, comparison: Comparison, snapshot: Snapshot) =>
  Effect.gen(function* () {
    const { base: head } = snapshot
    const refs = snapshot.refs ?? (yield* readGitRefs(cwd))
    const base = yield* diffBase(cwd, refs, comparison, head)
    const root = yield* checkoutRoot(cwd)
    const tracked = yield* trackedFiles(root, base.commit)
    const untracked = yield* untrackedPaths(root, 'latin1')
    const visible = tracked.slice(0, listedFiles)
    const drafts = untracked.slice(0, Math.min(untrackedPatches, untrackedSlots(tracked.length)))
    const paths = [...visible.filter(unstaged).map((file) => file.path), ...drafts]
    const effective = yield* attributes(root, [...visible.map((file) => file.path), ...drafts])
    const stamps = yield* Effect.forEach(paths, (path) => fileStamp(root, path), { concurrency: 8 })

    return jsonDigest([root, head, base, tracked.length, visible, untracked, effective, stamps])
  }).pipe(
    Effect.orElseSucceed(() =>
      jsonDigest([
        snapshot.base,
        snapshot.changes.files,
        snapshot.changes.total,
        snapshot.changes.additions,
        snapshot.changes.deletions,
      ]),
    ),
  )
