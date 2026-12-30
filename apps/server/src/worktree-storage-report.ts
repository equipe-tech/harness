import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import type {
  StorageEntry,
  StoragePolicy,
  StorageReport,
} from '@harness/contracts/workspace-repair'
import { Effect, Option } from 'effect'

import { jsonDigest } from './json-digest.ts'
import { diskFree } from './server-vitals.ts'
import { unavailable } from './workspace-unavailable.ts'
import { isBackupDirectory } from './worktree-backup-files.ts'
import { backupRef } from './worktree-backup.ts'
import { isDetachedWorktree } from './worktree-removal.ts'
import { placementRoot } from './worktree-root.ts'
import { inspectStorage, openRunPaths } from './worktree-storage-inspection.ts'
import type { StorageContext, StorageTarget } from './worktree-storage-inspection.ts'

const diskUsage = (path: string) =>
  Effect.tryPromise(async () => {
    const bytes = Number((await Bun.$`du -sk ${path}`.quiet().text()).split(/\s/u)[0]) * 1024

    return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null
  }).pipe(Effect.orElseSucceed(() => null))

type Row = StorageTarget & { readonly branch: string | null; readonly archivedAt: number | null }

const entrySize = Effect.fnUntraced(function* (
  { worktrees, canonical, catalog }: StorageContext,
  { project, path }: StorageTarget,
) {
  if (dirname(path) !== (yield* placementRoot(catalog, worktrees, project, path))) {
    return null
  }

  const real = yield* canonical(project, path)

  return Option.isSome(real) ? yield* diskUsage(real.value) : null
})

const inspectEntry = Effect.fnUntraced(function* (
  context: StorageContext,
  policy: StoragePolicy,
  row: Row,
): Effect.fn.Return<StorageEntry, unknown> {
  const { fs, catalog } = context
  const { path, project, branch, archivedAt } = row

  const base = {
    path,
    project,
    branch,
    bytes: null,
    snapshot: null,
    eligible: false,
    revision: jsonDigest(row),
  }

  const record = Option.getOrUndefined(yield* catalog.archives.reclaimed(path))
  const snapshot = record?.project === project ? backupRef(path, record.head) : null

  if (!(yield* fs.exists(path))) {
    const state = record?.project === project ? 'Reclaimed' : 'Missing'

    return { ...base, state, snapshot }
  }

  const state = archivedAt === null ? 'Active' : 'Archived'
  const bytes = yield* entrySize(context, row)

  if (state === 'Archived' && !record) {
    const inspection = yield* inspectStorage(context, row, policy).pipe(Effect.option)

    if (Option.isSome(inspection)) {
      const { revision, branch: current } = inspection.value

      return { ...base, state, branch: current, revision, bytes, eligible: true }
    }
  }

  return { ...base, state, bytes, snapshot }
})

const isInternalDirectory = (name: string) => isBackupDirectory(name) || isDetachedWorktree(name)

const orphans = Effect.fnUntraced(function* (
  { fs, worktrees }: StorageContext,
  projects: ReadonlyArray<string>,
  rows: ReadonlyArray<Row>,
) {
  const result: Array<StorageEntry> = []
  const known = new Set(rows.map(({ path }) => path))
  const roots = new Set<string>()

  for (const project of new Set([...projects, ...rows.map((row) => row.project)])) {
    const root = worktrees(project)

    if (roots.has(root)) {
      continue
    }

    roots.add(root)

    const children = yield* fs.readDirectoryEntries(root).pipe(Effect.orElseSucceed(() => []))

    for (const child of children) {
      const path = join(root, child.name)

      if (child.type !== 'Directory' || known.has(path) || isInternalDirectory(child.name)) {
        continue
      }

      result.push({
        project,
        path,
        branch: null,
        state: 'Orphan',
        eligible: false,
        snapshot: null,
        revision: jsonDigest([project, path]),
        bytes: yield* diskUsage(path),
      })
    }
  }

  return result
})

export const storageReport = (context: StorageContext) =>
  Effect.gen(function* () {
    const { catalog, worktrees, fs } = context
    const { storage } = catalog

    const policy = yield* storage.policy
    const rows = yield* storage.entries
    const projects = yield* catalog.projects

    const openRuns = yield* Effect.cached(openRunPaths(fs, catalog))
    const report = { ...context, openRuns }

    const entries = yield* Effect.forEach(rows, (row) => inspectEntry(report, policy, row), {
      concurrency: 2,
    })

    const extra = yield* orphans(context, projects, rows)
    const root = worktrees(rows[0]?.project ?? projects[0] ?? homedir())
    const volume = (yield* fs.exists(root)) ? root : homedir()

    return {
      ...policy,
      entries: [...entries, ...extra],
      events: yield* storage.events,
      freeBytes: yield* diskFree(volume).pipe(
        Effect.map((bytes) => (Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null)),
        Effect.orElseSucceed(() => null),
      ),
    } satisfies StorageReport
  }).pipe(Effect.mapError(unavailable))
