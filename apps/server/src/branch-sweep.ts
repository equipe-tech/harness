import { Effect, Option } from 'effect'

import { directoryIdentity, repository } from './checkout-repair-path.ts'
import { mergedBranches, retireMergedBranches } from './retired-branch.ts'
import { backupRef } from './worktree-backup.ts'
import type { StorageContext } from './worktree-storage-inspection.ts'

type Exclusive = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>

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
      yield* repository(fs, project)

      const identity = yield* directoryIdentity(fs, project)

      return Option.contains(yield* storage.directory(project), identity)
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
