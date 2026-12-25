import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Effect, Option } from 'effect'

import { ThreadCatalog, threadCatalogLayer } from './thread-runtime.ts'
import { startProject } from './thread-starts.fixture.ts'

const observed = { project: '/project', path: '/tree', branch: null, head: 'abc' }

test('upgrades a saved catalog and keeps the policy, revision and last 200 events across reopen', async () => {
  await Effect.gen(function* () {
    const { filename, catalog, thread } = yield* startProject
    const layer = threadCatalogLayer(filename)

    yield* catalog.create({ ...thread, cwd: '/tree' })

    using db = new Database(filename)

    db.run('DROP TABLE storage_events')

    yield* ThreadCatalog.use(({ storage }) =>
      Effect.gen(function* () {
        expect(yield* storage.policy).toEqual({ hours: 0, snapshotChanges: false })

        yield* storage.configure({ hours: 'Keep', snapshotChanges: true })

        yield* storage.remember(observed)

        for (let index = 0; index <= 200; index++) {
          yield* storage.log({ at: 7, path: '/tree', action: 'Failed', detail: String(index) })
        }
      }),
    ).pipe(Effect.provide(layer))

    const saved = yield* ThreadCatalog.use(({ storage }) =>
      Effect.all({ policy: storage.policy, events: storage.events, entries: storage.entries }),
    ).pipe(Effect.provide(layer))

    expect(saved.policy).toEqual({ hours: 'Keep', snapshotChanges: true })
    expect(saved.entries).toEqual([{ ...observed, archivedAt: null }])
    expect(saved.events).toHaveLength(200)
    expect(saved.events[0]).toEqual({ at: 7, path: '/tree', action: 'Failed', detail: '200' })
    expect(saved.events.at(-1)?.detail).toBe('1')
    expect(db.query('SELECT COUNT(*) FROM storage_events').values()).toEqual([[200]])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

test('lists a shared worktree once with the last archive time only after every user archives', async () => {
  await Effect.gen(function* () {
    const { catalog, thread } = yield* startProject
    const { storage, archives } = catalog
    const automaticBranch = { branch: 'initial', head: 'start', token: 'first' }
    const owner = yield* catalog.create({ ...thread, cwd: '/tree', automaticBranch })

    yield* catalog.create({ ...thread, origin: undefined, project: undefined })

    yield* catalog.create({ ...thread, origin: undefined })

    expect(yield* storage.entries).toEqual([
      { project: '/project', path: '/tree', branch: 'initial', head: 'start', archivedAt: null },
    ])

    yield* storage.remember(observed)

    yield* catalog.prepareWorker(ThreadId.make('worker'), owner)

    const visitor = yield* catalog.create({ ...thread, cwd: '/tree', origin: undefined })

    yield* archives.archive(owner, 12)

    expect(yield* storage.entries).toEqual([{ ...observed, archivedAt: null }])

    yield* archives.archive(visitor, 9)

    expect(yield* storage.entries).toEqual([{ ...observed, archivedAt: 12 }])

    yield* archives.recordReclaim(observed)

    expect(yield* storage.entries).toEqual([{ ...observed, archivedAt: 12 }])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

test('renames the observed branch without resetting its commit to the allocation commit', async () => {
  await Effect.gen(function* () {
    const { catalog, thread } = yield* startProject
    const automaticBranch = { branch: 'initial', head: 'start', token: 'first' }

    yield* catalog.create({ ...thread, cwd: '/tree', automaticBranch })

    yield* catalog.storage.remember({ ...observed, branch: 'initial' })

    yield* catalog.branches.rename('/tree', 'first', 'fix/login')

    expect(yield* catalog.storage.latest('/tree')).toEqual(
      Option.some({ path: '/tree', project: '/project', branch: 'fix/login', head: 'abc' }),
    )
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

test('skips identical observations and clears revisions on last deletion and path reuse', async () => {
  await Effect.gen(function* () {
    const { catalog, filename, thread } = yield* startProject
    const { storage, deletions } = catalog
    const owner = yield* catalog.create({ ...thread, cwd: '/tree' })
    const other = yield* catalog.create({ ...thread, cwd: '/tree', origin: undefined })

    yield* storage.remember({ ...observed, branch: 'topic' })

    yield* storage.remember(observed)

    using db = new Database(filename)

    db.run(`CREATE TRIGGER reject_rewrite BEFORE UPDATE ON worktree_revisions
      BEGIN SELECT RAISE(ABORT, 'unexpected update'); END`)

    yield* storage.remember(observed)

    yield* deletions.remove(other, [{ id: other, sequence: 0 }], null)

    expect(yield* storage.latest('/tree')).toEqual(Option.some(observed))

    yield* deletions.remove(owner, [{ id: owner, sequence: 0 }], null)

    expect(yield* storage.latest('/tree')).toEqual(Option.none())

    yield* storage.remember(observed)

    yield* catalog.create({ ...thread, cwd: '/tree' })

    expect(yield* storage.latest('/tree')).toEqual(Option.none())

    yield* storage.remember(observed)

    yield* catalog.create({
      ...thread,
      origin: undefined,
      cwd: '/tree',
      automaticBranch: { branch: 'new', head: 'def', token: 'second' },
    })

    expect(yield* storage.latest('/tree')).toEqual(Option.none())
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

test('keeps the directory identity through the last archived worktree user, then allows reuse', async () => {
  await Effect.gen(function* () {
    const { catalog, thread } = yield* startProject
    const { storage, deletions } = catalog
    const main = yield* catalog.create({ ...thread, project: undefined })
    const linked = yield* catalog.create({ ...thread, cwd: '/tree', origin: undefined })

    yield* storage.bindDirectory('/project', 'original')

    yield* catalog.archives.archive(linked, 7)

    yield* deletions.remove(main, [{ id: main, sequence: 0 }], null)

    yield* storage.bindDirectory('/project', 'replacement')

    expect(yield* storage.directory('/project')).toEqual(Option.some('original'))

    yield* deletions.remove(linked, [{ id: linked, sequence: 0 }], null)

    expect(yield* storage.directory('/project')).toEqual(Option.none())

    yield* catalog.create({ ...thread, project: undefined })

    yield* storage.bindDirectory('/project', 'replacement')

    expect(yield* storage.directory('/project')).toEqual(Option.some('replacement'))
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

test('reopening a catalog restores the trigger that forgets a directory with its last thread', async () => {
  await Effect.gen(function* () {
    const { catalog, filename, thread } = yield* startProject
    const { origin: _, ...settings } = thread
    const id = yield* catalog.create({ ...thread, project: undefined })
    const other = yield* catalog.create({ ...settings, project: undefined })

    yield* catalog.storage.bindDirectory('/project', 'original')

    using db = new Database(filename)

    db.run('DROP TRIGGER forget_project_directory')

    db.run("INSERT INTO project_directories VALUES ('/unused', 'stale')")

    yield* ThreadCatalog.use(({ storage, deletions }) =>
      Effect.gen(function* () {
        expect(yield* storage.directory('/unused')).toEqual(Option.none())

        yield* deletions.remove(id, [{ id, sequence: 0 }], null)

        expect(yield* storage.directory('/project')).toEqual(Option.some('original'))

        yield* deletions.remove(other, [{ id: other, sequence: 0 }], null)

        expect(yield* storage.directory('/project')).toEqual(Option.none())
      }),
    ).pipe(Effect.provide(threadCatalogLayer(filename)))
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})
