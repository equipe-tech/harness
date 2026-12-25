import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Fiber, FileSystem, Layer, Option } from 'effect'
import { TestClock } from 'effect/testing'

import { git } from './git-checkout.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { snapshotStore } from './worktree-backup.fixture.ts'
import { commit } from './worktree-placement.fixture.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'
import { archivedCheckout } from './worktree-storage-inspection.ts'

const scenario = Effect.gen(function* () {
  const { fs, directory, database, cwd: project } = yield* threadProject
  const root = join(directory, 'worktrees')
  const path = join(root, 'saved')

  yield* git(project, ['init', '-q', '--initial-branch=main'])

  yield* fs.writeFileString(join(project, 'tracked'), 'original\n')

  yield* fs.writeFileString(join(project, 'removed'), 'old\n')

  yield* git(project, ['add', '.'])

  yield* git(project, [...commit, '-qm', 'Initial'])

  yield* git(project, ['worktree', 'add', '-q', '-b', 'feature', path])

  const catalog = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)

  const create = (cwd: string) =>
    catalog.create({
      cwd,
      project,
      systemPrompt: '',
      model: 'fixture',
      thinking: 'low',
      speed: 'standard',
    })

  const owner = yield* create(path)
  const thread = { project, cwd: path, id: owner }
  const real = yield* fs.realPath(path)

  const service = (beforeTransfer: Effect.Effect<void> = Effect.void, remove = fs.remove) => {
    const files = Layer.succeed(FileSystem.FileSystem, {
      ...fs,
      remove,
      rename: (from, to) =>
        from === join(real, 'draft')
          ? beforeTransfer.pipe(Effect.andThen(fs.rename(from, to)))
          : fs.rename(from, to),
    })

    return Layer.build(
      worktreeReclaimLayer(() => root).pipe(
        Layer.provide([Layer.succeed(ThreadCatalog, catalog), files]),
      ),
    ).pipe(Effect.map(Context.get(WorktreeReclaim)))
  }

  const reclaim = yield* service()

  const archive = archivedCheckout(fs, thread).pipe(
    Effect.flatMap((identity) => catalog.archives.archive(owner, 100, identity)),
  )

  const restore = reclaim.restore(thread, catalog.archives.unarchive(owner))

  const entry = reclaim.storage.pipe(
    Effect.map((report) =>
      Option.getOrThrow(Option.fromNullishOr(report.entries.find((item) => item.path === path))),
    ),
  )

  return { fs, project, path, thread, catalog, create, reclaim, service, archive, restore, entry }
})

test('retention starts at the last archive, and automatic cleanup leaves orphans intact', async () => {
  const observed = await run(
    Effect.gen(function* () {
      const { fs, project, path, thread, create, catalog, reclaim, archive } = yield* scenario
      const other = yield* create(path)
      const orphan = join(path, '..', 'orphan')

      yield* git(project, ['worktree', 'add', '-q', '-b', 'orphan', orphan])

      yield* reclaim.configure({ hours: 1, snapshotChanges: false })

      yield* archive

      yield* TestClock.setTime(3_600_100)

      yield* reclaim.scheduled

      const active = yield* fs.exists(path)

      yield* catalog.archives.archive(other, 3_600_100, yield* archivedCheckout(fs, thread))

      yield* reclaim.reclaimIdle

      const deferred = yield* reclaim.reclaim(thread)
      const recent = yield* fs.exists(path)

      yield* TestClock.setTime(7_200_100)

      yield* reclaim.scheduled

      const report = yield* reclaim.storage

      return {
        active,
        deferred,
        recent,
        exists: yield* fs.exists(path),
        orphan: report.entries.find((row) => row.path === orphan),
      }
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(observed.active).toBe(true)
  expect(observed.deferred._tag).toBe('None')
  expect(observed.recent).toBe(true)
  expect(observed.exists).toBe(false)
  expect(observed.orphan).toMatchObject({ state: 'Orphan', eligible: false })
})

test('cleanup rejects edited bytes and restores the reviewed snapshot after restart', async () => {
  const observed = await run(
    Effect.gen(function* () {
      const { fs, path, project, thread, reclaim, service, archive, entry } = yield* scenario
      const tracked = join(path, 'tracked')
      const draft = join(path, 'draft')

      yield* fs.writeFileString(tracked, 'edited\n')

      yield* fs.remove(join(path, 'removed'))

      yield* fs.writeFileString(draft, 'first')

      yield* archive

      const held = yield* reclaim.reclaim(thread)

      yield* reclaim.configure({ hours: 'Keep', snapshotChanges: true })

      yield* reclaim.scheduled

      const preview = yield* entry

      yield* fs.writeFileString(draft, 'later')

      const stale = yield* reclaim.clean(preview).pipe(Effect.flip)

      yield* reclaim.clean(yield* entry)

      const removed = !(yield* fs.exists(path))
      const saved = yield* entry
      const ref = Option.getOrThrow(Option.fromNullishOr(saved.snapshot))
      const repo = yield* snapshotStore(fs, path)
      const backup = yield* git(repo, ['show', ref + ':draft'])
      const blob = yield* git(repo, ['rev-parse', ref + ':draft'])
      const restarted = yield* service()

      yield* restarted.restore(thread, Effect.void)

      return {
        held,
        preview,
        stale,
        removed,
        saved,
        backup,
        mode: (yield* fs.stat(repo)).mode & 0o777,
        refs: yield* git(project, ['for-each-ref', 'refs/harness/snapshots']),
        leaked: yield* Effect.isSuccess(git(project, ['cat-file', '-e', blob])),
        tracked: yield* fs.readFileString(tracked),
        draft: yield* fs.readFileString(draft),
        deleted: !(yield* fs.exists(join(path, 'removed'))),
        staged: yield* git(path, ['diff', '--cached', '--name-only']),
        actions: (yield* restarted.storage).events.map((event) => event.action),
      }
    }),
  )

  expect(observed.held).toMatchObject({ _tag: 'Kept', reason: 'UncommittedChanges' })
  expect(observed.preview).toMatchObject({ state: 'Archived', eligible: true })
  expect(observed.stale.reason).toBe('DeletionChanged')
  expect(observed.removed).toBe(true)
  expect(observed.saved).toMatchObject({ state: 'Reclaimed', eligible: false })
  expect(observed.backup).toBe('later')
  expect(observed.mode).toBe(0o700)
  expect(observed.refs).toBe('')
  expect(observed.leaked).toBe(false)
  expect(observed.tracked).toBe('edited\n')
  expect(observed.draft).toBe('later')
  expect(observed.deleted).toBe(true)
  expect(observed.staged).toBe('')
  expect(observed.actions).toContain('Snapshot')
  expect(observed.actions).toContain('Restored')
})

test('snapshots keep distinct staged and unstaged content without touching the index', async () => {
  const observed = await run(
    Effect.gen(function* () {
      const { fs, path, reclaim, archive, entry } = yield* scenario
      const file = join(path, 'tracked')
      const index = join(yield* git(path, ['rev-parse', '--absolute-git-dir']), 'index')

      yield* fs.writeFileString(file, 'staged')

      yield* git(path, ['add', 'tracked'])

      yield* fs.writeFileString(file, 'different')

      const original = yield* fs.readFile(index)

      yield* archive

      yield* reclaim.configure({ hours: 0, snapshotChanges: true })

      yield* reclaim.scheduled

      return {
        preview: yield* entry,
        original,
        current: yield* fs.readFile(index),
        working: yield* fs.readFileString(file),
      }
    }),
  )

  expect(observed.preview.eligible).toBe(false)
  expect(observed.current).toEqual(observed.original)
  expect(observed.working).toBe('different')
})

test('a missing checkout requires explicit recovery before activation', async () => {
  const observed = await run(
    Effect.gen(function* () {
      const { path, project, thread, restore, archive, entry, catalog } = yield* scenario

      yield* archive

      yield* git(project, ['worktree', 'remove', path])

      const failed = yield* restore.pipe(Effect.flip)
      const missing = yield* entry
      const saved = Option.getOrThrow(yield* catalog.find(thread.id))

      yield* git(project, ['worktree', 'add', '-q', path, 'feature'])

      yield* restore

      return { failed, missing, saved, restored: yield* entry }
    }),
  )

  expect(observed.failed).toMatchObject({ cause: { reason: 'BranchMissing' } })
  expect(observed.missing.state).toBe('Missing')
  expect(observed.saved.archivedAt).toBe(100)
  expect(observed.restored.state).toBe('Active')
})

test('an edit at the file handoff survives cleanup and subsequent sweeps', async () => {
  const observed = await run(
    Effect.gen(function* () {
      const { fs, path, service, archive, entry } = yield* scenario
      const draft = join(path, 'draft')

      const reclaim = yield* service(fs.writeFileString(draft, 'newer').pipe(Effect.orDie))

      yield* archive

      yield* fs.writeFileString(draft, 'first')

      yield* fs.writeFileString(join(path, 'before'), 'earlier change')

      yield* reclaim.configure({ hours: 'Keep', snapshotChanges: true })

      const error = yield* reclaim.clean(yield* entry).pipe(Effect.flip)

      yield* reclaim.configure({ hours: 0, snapshotChanges: true })

      yield* reclaim.scheduled

      return {
        error,
        before: yield* fs.readFileString(join(path, 'before')),
        contents: yield* fs.readFileString(draft),
        updated: yield* entry,
      }
    }),
  )

  expect(observed.error.reason).toBe('DeletionChanged')
  expect(observed.contents).toBe('newer')
  expect(observed.before).toBe('earlier change')
  expect(observed.updated).toMatchObject({ state: 'Archived', eligible: false })
})

test('restart recovers a held draft before activating the existing checkout', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, path, thread, service, archive, catalog } = yield* scenario
      const draft = join(path, 'draft')
      let held = ''

      const reclaim = yield* service(Effect.void, (file, options) => {
        if (file.endsWith('/original')) {
          held = file

          return fs.remove(join(path, 'missing'))
        }

        return fs.remove(file, options)
      })

      yield* fs.writeFileString(draft, 'preserved')

      yield* archive

      yield* reclaim.configure({ hours: 0, snapshotChanges: true })

      expect((yield* reclaim.reclaim(thread))._tag).toBe('Kept')
      expect(yield* fs.exists(path)).toBe(true)
      expect(yield* fs.exists(draft)).toBe(false)
      expect(yield* fs.readFileString(held)).toBe('preserved')

      yield* fs.makeTempDirectory({ directory: join(path, '..'), prefix: '.harness-stage-' })

      const notes = join(path, '..', '.harness-transfer-notes')

      yield* fs.makeDirectory(notes)

      const restarted = yield* service()
      const listed = (yield* restarted.storage).entries

      expect(listed.map((row) => [row.path, row.state])).toEqual([
        [path, 'Archived'],
        [notes, 'Orphan'],
      ])

      yield* restarted.restore(thread, catalog.archives.unarchive(thread.id))

      expect(yield* fs.readFileString(draft)).toBe('preserved')
      expect(yield* fs.exists(held)).toBe(false)
    }),
  )
})

test('interruption cannot strand changes and a missing snapshot refuses activation', async () => {
  const observed = await run(
    Effect.gen(function* () {
      const { fs, project, path, service, archive, entry, restore } = yield* scenario
      const draft = join(path, 'draft')
      const recorded = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const reclaim = yield* service(
        Deferred.succeed(recorded, undefined).pipe(Effect.andThen(Deferred.await(release))),
      )

      yield* archive

      yield* fs.writeFileString(draft, 'preserved')

      yield* fs.writeFileString(join(path, 'tracked'), 'also saved')

      yield* reclaim.configure({ hours: 0, snapshotChanges: true })

      const sweep = yield* Effect.forkChild(reclaim.scheduled)

      yield* Deferred.await(recorded)

      const stopping = yield* Effect.forkChild(Fiber.interrupt(sweep), { startImmediately: true })

      yield* Deferred.succeed(release, undefined)

      yield* Fiber.join(stopping)

      const removed = yield* entry
      const ref = Option.getOrThrow(Option.fromNullOr(removed.snapshot))
      const repo = yield* snapshotStore(fs, path)
      const commitId = yield* git(repo, ['rev-parse', '--verify', ref])

      yield* git(repo, ['update-ref', '-d', ref, commitId])

      const failed = yield* restore.pipe(Effect.flip)
      const pending = yield* entry

      yield* git(repo, ['update-ref', ref, commitId, ''])

      yield* git(project, ['worktree', 'add', '-q', path, 'feature'])

      yield* fs.writeFileString(draft, 'intervening')

      const conflict = yield* restore.pipe(Effect.flip)
      const protectedDraft = yield* fs.readFileString(draft)

      yield* fs.writeFileString(draft, 'preserved')

      yield* restore

      return {
        removed,
        failed,
        pending,
        conflict,
        protectedDraft,
        contents: yield* fs.readFileString(draft),
        tracked: yield* fs.readFileString(join(path, 'tracked')),
        active: yield* entry,
      }
    }),
  )

  expect(observed.removed.state).toBe('Reclaimed')
  expect(observed.failed._tag).toBe('WorktreeRestoreError')
  expect(observed.pending.state).toBe('Reclaimed')
  expect(observed.conflict._tag).toBe('WorktreeRestoreError')
  expect(observed.protectedDraft).toBe('intervening')
  expect(observed.contents).toBe('preserved')
  expect(observed.tracked).toBe('also saved')
  expect(observed.active.state).toBe('Active')
})

test('a Git conversion that loses bytes leaves the original worktree and index intact', async () => {
  const observed = await run(
    Effect.gen(function* () {
      const { fs, path, project, thread, reclaim, archive } = yield* scenario
      const draft = join(path, 'draft')
      const index = join(yield* git(path, ['rev-parse', '--absolute-git-dir']), 'index')

      yield* git(project, ['config', 'core.autocrlf', 'input'])

      yield* fs.writeFileString(draft, 'unsafe\r\n')

      yield* archive

      yield* reclaim.configure({ hours: 0, snapshotChanges: true })

      const before = yield* fs.readFile(index)
      const outcome = yield* reclaim.reclaim(thread)

      yield* reclaim.scheduled

      return {
        actions: (yield* reclaim.storage).events.map((event) => event.action),
        before,
        outcome,
        current: yield* fs.readFile(index),
        contents: yield* fs.readFileString(draft),
      }
    }),
  )

  expect(observed.actions).toEqual(['Failed'])
  expect(observed.outcome._tag).toBe('Kept')
  expect(observed.current).toEqual(observed.before)
  expect(observed.contents).toBe('unsafe\r\n')
})

test('a failed activation keeps the recovery record across sweeps until a successful retry', async () => {
  const observed = await run(
    Effect.gen(function* () {
      const { fs, path, thread, reclaim, archive, restore, entry } = yield* scenario
      const file = join(path, 'draft')

      yield* fs.writeFileString(file, 'recover me')

      yield* archive

      yield* reclaim.configure({ hours: 0, snapshotChanges: true })

      yield* reclaim.scheduled

      const saved = yield* entry
      const failure = yield* reclaim.restore(thread, Effect.fail('not activated')).pipe(Effect.flip)

      yield* reclaim.scheduled

      yield* reclaim.scheduled

      const pending = yield* entry
      const contents = yield* fs.readFileString(file)

      yield* restore

      return { failure, saved, pending, contents, active: yield* entry }
    }),
  )

  expect(observed.failure).toBe('not activated')
  expect(observed.saved.state).toBe('Reclaimed')
  expect(observed.pending).toMatchObject({ state: 'Archived', snapshot: observed.saved.snapshot })
  expect(observed.contents).toBe('recover me')
  expect(observed.active).toMatchObject({ state: 'Active', snapshot: null })
})
