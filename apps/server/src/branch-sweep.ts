import { join } from 'node:path'

import { Effect, Option } from 'effect'

import { directoryIdentity, isOid, linkedDirectory, repository } from './checkout-repair-path.ts'
import { git } from './git-checkout.ts'
import { mergedBranches, retireMergedBranches } from './retired-branch.ts'
import { backupRef } from './worktree-backup.ts'
import type { StorageContext } from './worktree-storage-inspection.ts'

export type Exclusive = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>

const hasSavedCommit = (project: string, heads: ReadonlyArray<string>) =>
  git(
    project,
    ['--no-lazy-fetch', 'cat-file', '--batch-check=%(objecttype)'],
    heads.join('\n'),
  ).pipe(Effect.map((types) => types.split('\n').includes('commit')))

export const reservedBranches = Effect.fnUntraced(function* (
  { catalog }: StorageContext,
  project: string,
) {
  const { archives, storage } = catalog
  const reserved = new Set<string>()

  for (const row of yield* storage.entries) {
    if (row.project !== project) {
      continue
    }

    const record = Option.getOrUndefined(yield* archives.reclaimed(row.path))
    const settled = record !== undefined && backupRef(record.path, record.head) === null
    const branch = record === undefined ? row.branch : record.branch

    if (branch !== null && !settled) {
      reserved.add(branch)
    }
  }

  return reserved
})

export const sweepMergedBranches = (context: StorageContext, exclusive: Exclusive) => {
  const { fs, catalog } = context
  const { storage } = catalog

  const registered = (project: string) =>
    Effect.gen(function* () {
      const common = yield* repository(fs, project)
      const identity = yield* directoryIdentity(fs, project)

      if (!Option.contains(yield* storage.directory(project), identity)) {
        return false
      }

      const rows = (yield* storage.entries).filter((row) => row.project === project)

      for (const { path } of rows) {
        if (yield* fs.exists(join(path, '.git'))) {
          yield* linkedDirectory(fs, common, yield* fs.realPath(path))
        }
      }

      return yield* hasSavedCommit(
        project,
        rows.flatMap(({ head }) => (isOid(head) ? [head] : [])),
      )
    }).pipe(Effect.orElseSucceed(() => false))

  const sweep = (project: string) =>
    Effect.gen(function* () {
      if (!(yield* registered(project))) {
        return
      }

      const merged = yield* mergedBranches(project, 'refs/heads')

      if (merged.length === 0) {
        return
      }

      yield* Effect.gen(function* () {
        const { hours } = yield* storage.policy

        if (hours === 'Keep' || !(yield* registered(project))) {
          return
        }

        const reserved = yield* reservedBranches(context, project)

        yield* retireMergedBranches(
          project,
          merged.filter(({ branch }) => !reserved.has(branch)),
        )
      }).pipe(exclusive)
    }).pipe(Effect.catch(() => Effect.logWarning('Kept some merged branches.')))

  return storage.entries.pipe(
    Effect.flatMap((rows) =>
      Effect.forEach(new Set(rows.map((row) => row.project)), sweep, { discard: true }),
    ),
  )
}
