import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ThreadId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, FileSystem, Layer } from 'effect'

import { makeCheckoutRepair } from './checkout-repair.ts'
import { createBranch, git } from './git-checkout.ts'
import { run } from './scenario.test-utils.ts'

const branch = 'fix/checkout'
const ref = 'refs/heads/fix/checkout'
const remote = 'refs/remotes/origin/fix/checkout'
const token = 'harness-placement-test'

const commit = (path: string, message: string) =>
  git(path, ['-c', 'commit.gpgSign=false', 'commit', '-qam', message])

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
  const project = join(directory, 'project')
  const root = join(directory, 'worktrees')
  const path = join(root, 'saved path')

  const catalog = Context.get(
    yield* Layer.build(threadCatalogLayer(join(directory, 'threads.sqlite'))),
    ThreadCatalog,
  )

  yield* fs.makeDirectory(project)

  yield* git(project, ['init', '--quiet', '--initial-branch=main'])

  yield* git(project, ['config', 'user.name', 'Fixture'])

  yield* git(project, ['config', 'user.email', 'fixture@example.com'])

  yield* git(project, ['config', 'core.hooksPath', '/dev/null'])

  yield* fs.writeFileString(join(project, 'file'), 'initial')

  yield* git(project, ['add', 'file'])

  yield* commit(project, 'Initial')

  const head = yield* git(project, ['rev-parse', 'HEAD'])

  yield* createBranch(project, ref, head, token)

  yield* git(project, ['worktree', 'add', path, branch])

  const id = yield* catalog.create({
    project,
    cwd: path,
    systemPrompt: '',
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
    automaticBranch: { branch, head, token },
  })

  const load = (key: ThreadId) =>
    catalog.find(key).pipe(
      Effect.flatMap(Effect.fromOption),
      Effect.map((saved) => ({ ...saved, id: key })),
    )

  const thread = yield* load(id)
  const engine = makeCheckoutRepair(catalog, fs, () => root)
  const remove = git(project, ['worktree', 'remove', path])

  const advance = (cwd: string) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(join(cwd, 'file'), 'advanced')

      yield* commit(cwd, 'Advance')

      return yield* git(cwd, ['rev-parse', 'HEAD'])
    })

  return { fs, project, root, path, catalog, id, thread, engine, load, remove, head, advance }
})

test('a worker restores its coordinator’s advanced branch without pruning other stale entries', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, root, path, catalog, id, thread, engine, load, advance } = yield* fixture
      const tip = yield* advance(path)
      const worker = ThreadId.make('worker')
      const other = join(root, 'other')

      yield* catalog.prepareWorker(worker, id)

      yield* git(project, ['worktree', 'add', '-b', 'other', other])

      yield* fs.remove(other, { recursive: true })

      yield* fs.remove(path, { recursive: true })

      yield* engine.ensure(yield* load(worker))

      expect(yield* git(path, ['symbolic-ref', 'HEAD'])).toBe(ref)
      expect(yield* git(path, ['rev-parse', 'HEAD'])).toBe(tip)
      expect(yield* fs.readFileString(join(path, 'file'))).toBe('advanced')

      expect(yield* git(project, ['worktree', 'list', '--porcelain'])).toContain(
        'branch refs/heads/other',
      )

      yield* fs.writeFileString(join(path, 'file'), 'unsaved')

      expect(yield* engine.inspect(thread)).toMatchObject({ branch, head: tip, failure: null })

      expect(yield* fs.readFileString(join(path, 'file'))).toBe('unsaved')
    }),
  )
})

test('Restore binds the reviewed local tip and refuses another thread or a changed branch', async () => {
  await run(
    Effect.gen(function* () {
      const { project, path, id, thread, engine, remove, advance } = yield* fixture

      yield* remove

      const { revision, failure } = yield* engine.inspect(thread)
      const request = { id, revision, action: { _tag: 'Restore' } } as const

      expect(failure).toBe('WorktreeMissing')

      expect(
        (yield* Effect.flip(engine.ensure({ ...thread, id: ThreadId.make('other') }))).reason,
      ).toBe('WorktreeConflict')

      const tip = yield* advance(project)

      yield* git(project, ['update-ref', ref, tip])

      expect((yield* Effect.flip(engine.repair(thread, request))).reason).toBe('Busy')

      const current = yield* engine.inspect(thread)

      yield* engine.repair(thread, { ...request, revision: current.revision })

      expect(yield* git(path, ['rev-parse', 'HEAD'])).toBe(tip)
      expect(yield* git(path, ['symbolic-ref', 'HEAD'])).toBe(ref)
    }),
  )
})

test('a deleted and reused branch at the identical tip is not the original branch', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, path, thread, engine, remove, id } = yield* fixture

      yield* remove

      const { revision } = yield* engine.inspect(thread)

      yield* git(project, ['branch', '-D', branch])

      yield* git(project, ['branch', branch])

      expect((yield* Effect.flip(engine.ensure(thread))).reason).toBe('BranchMissing')

      expect(
        (yield* Effect.flip(engine.repair(thread, { id, revision, action: { _tag: 'Restore' } })))
          .reason,
      ).toBe('Busy')

      expect(yield* fs.exists(path)).toBe(false)

      yield* git(project, ['worktree', 'add', path, branch])

      expect(yield* engine.inspect(thread)).toMatchObject({
        failure: 'WorktreeConflict',
        branch: null,
        head: null,
      })
    }),
  )
})

test('Commit uses the last verified commit rather than the allocation head or a reused branch', async () => {
  await run(
    Effect.gen(function* () {
      const { project, path, engine, thread, catalog, remove, id, advance, head } = yield* fixture
      const tip = yield* advance(path)

      yield* catalog.storage.remember({ path, project, branch, head: tip })

      yield* remove

      yield* git(project, ['branch', '-D', branch])

      yield* git(project, ['branch', branch])

      const report = yield* engine.inspect(thread)

      expect(report.head).toBe(tip)

      yield* engine.repair(thread, { id, revision: report.revision, action: { _tag: 'Commit' } })

      const restored = yield* engine.inspect(thread)

      expect(restored).toMatchObject({ head: tip, branch: null, failure: null })

      expect(yield* git(path, ['rev-parse', 'HEAD'])).toBe(tip)
      expect(yield* git(path, ['branch', '--show-current'])).toBe('')
      expect(yield* git(project, ['rev-parse', ref])).toBe(head)
    }),
  )
})

test('Remote uses only a unique cached remote-tracking ref and rejects a stale confirmation', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, path, thread, engine, id, advance, head } = yield* fixture

      yield* fs.remove(path, { recursive: true })

      yield* git(project, ['update-ref', '-d', ref])

      yield* git(project, ['update-ref', remote, head])

      yield* git(project, ['update-ref', 'refs/remotes/second/fix/checkout', head])

      expect((yield* engine.inspect(thread)).remote).toBeNull()

      yield* git(project, ['update-ref', '-d', 'refs/remotes/second/fix/checkout'])

      const report = yield* engine.inspect(thread)
      const request = { id, revision: report.revision, action: { _tag: 'Remote' } } as const

      expect(report).toMatchObject({ failure: 'BranchMissing', remote })

      const tip = yield* advance(project)

      yield* git(project, ['update-ref', remote, tip])

      expect((yield* Effect.flip(engine.repair(thread, request))).reason).toBe('Busy')
      expect(yield* fs.exists(path)).toBe(false)

      const { revision } = yield* engine.inspect(thread)

      yield* engine.repair(thread, { ...request, revision })

      const restored = yield* engine.inspect(thread)

      expect(restored).toMatchObject({ head: tip, branch: null, failure: null })

      expect(yield* git(path, ['rev-parse', 'HEAD'])).toBe(tip)
      expect(yield* git(path, ['branch', '--show-current'])).toBe('')
      expect(yield* git(project, ['branch', '--list', branch])).toBe('')
    }),
  )
})

test('without an ownership record the original commit is only an explicit recovery source', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, path, thread, engine, catalog, id, remove, head } = yield* fixture

      yield* remove

      yield* catalog.branches.forget(path)

      yield* catalog.archives.recordReclaim({ path, project, branch, head })

      expect((yield* Effect.flip(engine.ensure(thread))).reason).toBe('BranchMissing')
      expect(yield* fs.exists(path)).toBe(false)

      const report = yield* engine.inspect(thread)

      expect(report.head).toBe(head)

      yield* engine.repair(thread, { id, revision: report.revision, action: { _tag: 'Commit' } })

      expect(yield* git(path, ['branch', '--show-current'])).toBe('')
      expect(yield* git(path, ['rev-parse', 'HEAD'])).toBe(head)
    }),
  )
})

test('verifies packed refs and rejects a copied Git pointer, a broken ref and a missing project', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, root, path, thread, engine, head } = yield* fixture
      const copy = join(root, 'copy')

      yield* git(project, ['pack-refs', '--all'])

      expect(yield* engine.inspect(thread)).toMatchObject({ head, branch, failure: null })

      yield* fs.makeDirectory(copy)

      yield* fs.copyFile(join(path, '.git'), join(copy, '.git'))

      expect((yield* engine.inspect({ ...thread, cwd: copy })).failure).toBe('WorktreeConflict')

      yield* git(project, ['update-ref', '-d', ref])

      expect((yield* engine.inspect(thread)).failure).toBe('BranchMissing')

      yield* fs.rename(project, join(root, 'relocated'))

      expect((yield* engine.inspect(thread)).failure).toBe('RepositoryUnavailable')
    }),
  )
})

test('a moved checkout is an alternate, never a second checkout or an engine relocation', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, root, path, thread, engine, id, load, catalog } = yield* fixture
      const alternate = join(root, 'moved')

      yield* git(project, ['worktree', 'move', path, alternate])

      const report = yield* engine.inspect(thread)
      const action = { _tag: 'Reconnect', path: alternate } as const
      const reconnect = engine.repair(thread, { id, revision: report.revision, action })

      expect(report).toMatchObject({ failure: 'WorktreeConflict', alternate })
      expect((yield* Effect.flip(engine.ensure(thread))).reason).toBe('WorktreeConflict')
      expect((yield* Effect.flip(reconnect)).reason).toBe('InvalidInput')
      expect(yield* fs.exists(path)).toBe(false)
      expect(yield* git(alternate, ['symbolic-ref', 'HEAD'])).toBe(ref)

      yield* catalog.storage.reconnect({
        id,
        path,
        project,
        nextPath: alternate,
        nextProject: project,
      })

      expect(yield* engine.inspect(yield* load(id))).toMatchObject({
        path: alternate,
        branch,
        failure: null,
      })
    }),
  )
})

test('refuses a dangling symlink and a foreign repository at a registered path', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, root, path, thread, engine } = yield* fixture
      const outside = join(root, 'not-created')

      yield* fs.remove(path, { recursive: true })

      yield* fs.symlink(outside, path)

      expect((yield* engine.inspect(thread)).failure).toBe('WorktreeConflict')
      expect(yield* fs.exists(outside)).toBe(false)

      yield* fs.remove(path)

      yield* fs.makeDirectory(path)

      yield* git(path, ['init', '--quiet', '--initial-branch=foreign'])

      expect((yield* engine.inspect(thread)).failure).toBe('WorktreeConflict')
      expect(yield* git(path, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/foreign')
    }),
  )
})

test('preserves a locked or staged stale checkout and a manually moved sibling', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, path, root, thread, engine } = yield* fixture
      const alternate = join(root, 'manual')
      const admin = yield* git(path, ['rev-parse', '--absolute-git-dir'])

      yield* fs.rename(path, alternate)

      expect((yield* engine.inspect(thread)).alternate).toBe(alternate)

      yield* fs.rename(alternate, path)

      yield* fs.writeFileString(join(path, 'file'), 'staged')

      yield* git(path, ['add', 'file'])

      yield* git(project, ['worktree', 'lock', path])

      yield* fs.remove(path, { recursive: true })

      expect((yield* Effect.flip(engine.ensure(thread))).reason).toBe('WorktreeConflict')

      yield* git(project, ['worktree', 'unlock', path])

      expect((yield* Effect.flip(engine.ensure(thread))).reason).toBe('WorktreeConflict')
      expect(yield* git(project, [`--git-dir=${admin}`, 'show', ':file'])).toBe('staged')
    }),
  )
})

test('a remembered manual switch is not permission to recreate either branch automatically', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, path, engine, thread, catalog, remove, advance, head } = yield* fixture

      yield* catalog.storage.remember({ project, path, branch, head })

      yield* git(path, ['switch', '-c', 'personal'])

      const tip = yield* advance(path)

      expect(yield* engine.inspect(thread)).toMatchObject({
        failure: null,
        branch: 'personal',
        head: tip,
      })

      yield* catalog.storage.remember({ project, path, branch: 'personal', head: tip })

      yield* remove

      expect((yield* Effect.flip(engine.ensure(thread))).reason).toBe('BranchMissing')
      expect(yield* fs.exists(path)).toBe(false)
      expect(yield* engine.inspect(thread)).toMatchObject({ branch: 'personal', head: tip })
    }),
  )
})

test('a catalog rename preserves branch continuity across later commits', async () => {
  await run(
    Effect.gen(function* () {
      const { project, path, engine, thread, catalog, remove, advance, head } = yield* fixture

      yield* catalog.storage.remember({ project, path, branch, head })

      yield* git(path, ['branch', '-m', 'fix/renamed'])

      yield* catalog.branches.rename(path, token, 'fix/renamed')

      const tip = yield* advance(path)

      expect(yield* engine.inspect(thread)).toMatchObject({
        branch: 'fix/renamed',
        head: tip,
        failure: null,
      })

      yield* catalog.storage.remember({ project, path, branch: 'fix/renamed', head: tip })

      yield* remove

      yield* engine.ensure(thread)

      expect(yield* git(path, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/fix/renamed')
      expect(yield* git(path, ['rev-parse', 'HEAD'])).toBe(tip)
    }),
  )
})

test('a replacement in the same repository cannot supply a remembered recovery target', async () => {
  await run(
    Effect.gen(function* () {
      const { project, path, root, engine, thread, catalog, remove, advance, head } = yield* fixture
      const alternate = join(root, 'original')

      yield* catalog.storage.remember({ project, path, branch, head })

      yield* git(project, ['worktree', 'move', path, alternate])

      yield* git(project, ['worktree', 'add', '-b', 'other', path])

      yield* advance(path)

      expect(yield* engine.inspect(thread)).toMatchObject({
        failure: 'WorktreeConflict',
        branch: null,
        head: null,
        alternate,
      })

      yield* remove

      yield* git(project, ['worktree', 'add', '--detach', path, head])

      expect(yield* engine.inspect(thread)).toMatchObject({
        failure: 'WorktreeConflict',
        alternate,
      })

      yield* remove

      expect(yield* engine.inspect(thread)).toMatchObject({ branch, head, alternate })
    }),
  )
})
