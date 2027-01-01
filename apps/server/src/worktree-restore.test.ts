import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join, relative } from 'node:path'

import { ThreadId } from '@harness/contracts/ids'
import {
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, FileSystem, Layer, Option } from 'effect'

import { git } from './git-checkout.ts'
import { archivedAndCleaned, run, threadProject } from './scenario.test-utils.ts'
import { ThreadArchive, threadArchiveLayer } from './thread-archive.ts'
import { ThreadExecution } from './thread-execution.ts'
import { commit } from './worktree-placement.fixture.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'

const checkout = Effect.fnUntraced(function* (intervene: 'late' | 'overwrite' | null = null) {
  const { fs, directory, database, cwd: project } = yield* threadProject
  const root = join(directory, 'worktrees')
  const path = join(root, 'feature')

  yield* git(project, ['init', '-q', '--initial-branch=main'])

  yield* git(project, [...commit, '--allow-empty', '-qm', 'Initial'])

  yield* git(project, ['worktree', 'add', '-q', '-b', 'feature', path])

  const draft = join(yield* fs.realPath(path), 'draft')
  const late = join(path, 'late')

  const files = Layer.succeed(FileSystem.FileSystem, {
    ...fs,
    rename: (from, to) =>
      fs
        .rename(from, to)
        .pipe(
          Effect.tap(() =>
            from === draft && intervene ? fs.writeFileString(late, 'new') : Effect.void,
          ),
        ),
    link: (from, to) =>
      fs
        .link(from, to)
        .pipe(
          Effect.tap(() =>
            to === draft && intervene === 'overwrite'
              ? fs.writeFileString(draft, 'changed')
              : Effect.void,
          ),
        ),
  })

  const services = yield* Layer.build(
    threadArchiveLayer(yield* makeThreadAuthority).pipe(
      Layer.provide(ThreadExecution.readOnly),
      Layer.provideMerge(worktreeReclaimLayer(() => root)),
      Layer.provideMerge(threadCatalogLayer(database)),
      Layer.provide(files),
    ),
  )

  const catalog = Context.get(services, ThreadCatalog)
  const reclaim = Context.get(services, WorktreeReclaim)
  const archive = Context.get(services, ThreadArchive)

  const id = yield* catalog.create({
    cwd: path,
    project,
    systemPrompt: '',
    model: 'fixture',
    thinking: 'low',
    speed: 'standard',
  })

  const saved = (member = id) => catalog.find(member).pipe(Effect.map(Option.getOrThrow))
  const pending = catalog.archives.reclaimed(path).pipe(Effect.map(Option.isSome))

  yield* reclaim.configure({ hours: 0, snapshotChanges: true })

  return {
    fs,
    database,
    project,
    path,
    draft,
    late,
    id,
    saved,
    pending,
    catalog,
    reclaim,
    archive: archivedAndCleaned(archive, id),
    restore: archive.unarchive(id),
  }
})

test('verified rollback releases the checkout and preserves a late file', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, draft, late, archive, restore, pending } = yield* checkout('late')

      yield* fs.writeFileString(draft, 'saved')

      expect((yield* archive)._tag).toBe('Kept')
      expect(yield* pending).toBe(false)

      yield* restore

      expect(yield* fs.readFileString(draft)).toBe('saved')
      expect(yield* fs.readFileString(late)).toBe('new')
    }),
  )
})

test('rollback retains the snapshot if a restored file no longer matches', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, draft, archive, pending } = yield* checkout('overwrite')

      yield* fs.writeFileString(draft, 'saved')

      expect((yield* archive)._tag).toBe('Kept')
      expect(yield* fs.readFileString(draft)).toBe('changed')
      expect(yield* pending).toBe(true)
    }),
  )
})

test('activation, the restored checkout observation and reclaim deletion commit together', async () => {
  await run(
    Effect.gen(function* () {
      const {
        fs,
        database,
        path,
        project,
        id,
        catalog,
        reclaim,
        archive,
        restore,
        saved,
        pending,
      } = yield* checkout()

      const worker = ThreadId.make('worker')

      const previous = {
        path,
        project,
        head: yield* git(path, ['rev-parse', 'HEAD']),
        branch: 'feature',
      }

      yield* catalog.prepareWorker(worker, id)

      yield* catalog.storage.remember(previous)

      yield* git(path, ['switch', '-qc', 'next'])

      yield* git(path, [...commit, '--allow-empty', '-qm', 'Next'])

      const head = yield* git(path, ['rev-parse', 'HEAD'])

      expect((yield* archive)._tag).toBe('Removed')

      using db = new Database(database)

      db.run(`CREATE TRIGGER reject_restore BEFORE DELETE ON reclaimed_worktrees
        BEGIN SELECT RAISE(ABORT, 'rejected'); END`)

      expect((yield* Effect.flip(restore)).reason).toBe('Unavailable')
      expect((yield* saved()).archivedAt).toBeNumber()
      expect((yield* saved(worker)).archivedAt).toBeNumber()
      expect(yield* pending).toBe(true)
      expect(yield* fs.exists(path)).toBe(false)
      expect(yield* catalog.storage.latest(path)).toEqual(Option.some(previous))
      expect((yield* catalog.storage.events).map((event) => event.action)).not.toContain('Restored')

      db.run('DROP TRIGGER reject_restore')

      yield* restore

      expect((yield* saved()).archivedAt).toBeNull()
      expect((yield* saved(worker)).archivedAt).toBeNull()
      expect(yield* pending).toBe(false)

      expect(yield* catalog.storage.latest(path)).toEqual(
        Option.some({ path, project, head, branch: 'next' }),
      )

      expect((yield* reclaim.recovery.inspect({ ...(yield* saved()), id })).failure).toBeNull()
      expect((yield* catalog.storage.events)[0]?.action).toBe('Restored')
    }),
  )
})

test.each([
  { mode: 'replaced', contents: null },
  { mode: 'ignored', contents: 'only copy' },
  { mode: 'untracked', contents: 'only copy' },
])('keeps the checkout after a failed activation: $mode', ({ mode, contents }) =>
  run(
    Effect.gen(function* () {
      const { fs, project, path, id, reclaim, archive, pending } = yield* checkout()

      yield* archive

      const fail = Effect.gen(function* () {
        if (mode === 'replaced') {
          yield* git(project, ['worktree', 'remove', path])

          yield* git(project, ['worktree', 'add', path, 'feature'])
        } else {
          if (mode === 'ignored') {
            yield* fs.writeFileString(join(project, '.git', 'info', 'exclude'), 'local\n')
          }

          yield* fs.writeFileString(join(path, 'local'), 'only copy')
        }

        return yield* Effect.fail('rejected')
      })

      const failure = yield* Effect.flip(reclaim.restore({ cwd: path, project, id }, fail))

      expect(failure).toBe('rejected')
      expect(yield* fs.exists(path)).toBe(true)
      expect(yield* pending).toBe(true)
      expect(yield* git(path, ['branch', '--show-current'])).toBe('feature')

      const file = yield* Effect.option(fs.readFileString(join(path, 'local')))

      expect(Option.getOrNull(file)).toBe(contents)
    }),
  ),
)

test('a detached snapshot restores its base after the last public ref disappears', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, path, draft, catalog, archive, restore } = yield* checkout()

      yield* git(path, ['switch', '-q', '--detach'])

      yield* git(path, [...commit, '--allow-empty', '-qm', 'Detached'])

      const head = yield* git(path, ['rev-parse', 'HEAD'])

      yield* git(project, ['tag', 'temporary', head])

      yield* fs.writeFileString(draft, 'saved')

      expect((yield* archive)._tag).toBe('Removed')

      yield* git(project, ['tag', '-d', 'temporary'])

      yield* restore

      expect(yield* fs.readFileString(draft)).toBe('saved')

      expect(yield* catalog.storage.latest(path)).toEqual(
        Option.some({ path, project, head, branch: null }),
      )
    }),
  )
})

test('an advanced branch blocks activation even when its checkout is already present', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, path, archive, restore, pending, saved } = yield* checkout()

      expect((yield* archive)._tag).toBe('Removed')

      yield* git(project, [...commit, '--allow-empty', '-qm', 'Advanced'])

      yield* git(project, ['branch', '-f', 'feature', 'HEAD'])

      expect((yield* Effect.flip(restore)).reason).toBe('WorktreeConflict')
      expect(yield* fs.exists(path)).toBe(false)

      yield* git(project, ['worktree', 'add', '-q', path, 'feature'])

      expect((yield* Effect.flip(restore)).reason).toBe('WorktreeConflict')
      expect((yield* saved()).archivedAt).toBeNumber()
      expect(yield* pending).toBe(true)
    }),
  )
})

test('a deleted branch restores the exact commit with a verified detached receipt', async () => {
  await run(
    Effect.gen(function* () {
      const { project, path, archive, restore, saved, id, reclaim, catalog } = yield* checkout()
      const head = yield* git(path, ['rev-parse', 'HEAD'])

      expect((yield* archive)._tag).toBe('Removed')

      yield* git(project, ['branch', '-d', 'feature'])

      yield* restore

      const thread = { ...(yield* saved()), id }

      expect((yield* reclaim.recovery.inspect(thread, 'DetachedRepair')).failure).toBeNull()

      expect(yield* catalog.storage.latest(path)).toEqual(
        Option.some({ path, project, head, branch: null }),
      )
    }),
  )
})

test('Keep activates a linked checkout with a relative registration and no cleanup eligibility', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, path, archive, restore, reclaim, saved } = yield* checkout()
      const admin = yield* git(path, ['rev-parse', '--absolute-git-dir'])
      const real = yield* fs.realPath(path)

      yield* reclaim.configure({ hours: 'Keep', snapshotChanges: false })

      yield* archive

      yield* fs.writeFileString(join(admin, 'gitdir'), relative(admin, join(real, '.git')) + '\n')

      yield* fs.writeFileString(join(admin, 'locked'), 'Keep this checkout')

      yield* restore

      expect((yield* saved()).archivedAt).toBeNull()
    }),
  )
})

test('retention refuses a replacement linked at the archived path even on the same branch', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, path, archive, reclaim, pending } = yield* checkout()
      const moved = path + '-moved'

      yield* reclaim.configure({ hours: 'Keep', snapshotChanges: false })

      yield* archive

      yield* git(project, ['worktree', 'move', path, moved])

      yield* git(moved, ['switch', '--detach'])

      yield* git(project, ['worktree', 'add', path, 'feature'])

      yield* fs.writeFileString(join(project, '.git', 'info', 'exclude'), 'private.local\n')

      yield* fs.writeFileString(join(path, 'private.local'), 'outside the archive')

      yield* reclaim.configure({ hours: 0, snapshotChanges: true })

      yield* reclaim.scheduled

      expect(yield* fs.readFileString(join(path, 'private.local'))).toBe('outside the archive')
      expect(yield* pending).toBe(false)

      expect((yield* reclaim.storage).entries.find((entry) => entry.path === path)?.eligible).toBe(
        false,
      )
    }),
  )
})
