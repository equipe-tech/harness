import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, Layer, Option } from 'effect'

import { seedRoom } from './room-logs.fixture.ts'
import { startProject } from './thread-starts.fixture.ts'

const observed = { path: '/old', project: '/project', branch: 'topic', head: 'later' }
const automaticBranch = { branch: 'topic', head: 'initial', token: 'owner' }
const target = { nextPath: '/new', nextProject: '/moved' }
const rejected = { _tag: 'ThreadCatalogError', operation: 'update' }

const checkout = Effect.gen(function* () {
  const { filename, catalog, thread } = yield* startProject
  const id = yield* catalog.create({ ...thread, cwd: '/old', automaticBranch })
  const request = { id, path: '/old', project: '/project', ...target }
  const worker = ThreadId.make('worker')

  yield* catalog.prepareWorker(worker, id)

  yield* catalog.storage.remember(observed)

  return { filename, catalog, thread, id, worker, request }
})

test('moves only the coordinator and workers with both revisions, even with an open run', async () => {
  await Effect.gen(function* () {
    const { filename, catalog, thread, id, worker, request } = yield* checkout
    const { storage, branches } = catalog
    const other = yield* catalog.create({ ...thread, cwd: '/other', origin: undefined })

    yield* ThreadStore.use((store) =>
      store.append(id, {
        _tag: 'InputAccepted',
        inputId: thread.origin,
        runId: RunId.make('parked'),
      }),
    ).pipe(Effect.provide(ThreadStore.sqlite(filename)))

    yield* storage.reconnect(request)

    for (const member of [id, worker]) {
      expect(Option.getOrThrow(yield* catalog.find(member))).toMatchObject({
        cwd: '/new',
        project: '/moved',
      })
    }

    expect(Option.getOrThrow(yield* catalog.find(other)).cwd).toBe('/other')
    expect(yield* catalog.openRunDirectories).toEqual(['/new'])
    expect(yield* branches.find('/old')).toEqual(Option.none())
    expect(yield* storage.latest('/old')).toEqual(Option.none())

    expect(yield* branches.find('/new')).toEqual(
      Option.some({ ...automaticBranch, path: '/new', project: '/moved', owner: id }),
    )

    expect(yield* storage.latest('/new')).toEqual(
      Option.some({ path: '/new', project: '/moved', branch: 'topic', head: 'later' }),
    )

    expect(yield* storage.reconnect(request).pipe(Effect.flip)).toMatchObject(rejected)
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

test('moves the room before its last coordinator so that unread posts survive reconnect', async () => {
  await Effect.gen(function* () {
    const { catalog, filename, thread } = yield* startProject

    yield* Layer.build(ThreadStore.sqlite(filename))

    const a = yield* catalog.create({ ...thread, startId: ThreadId.make('a'), cwd: '/first' })

    const b = yield* catalog.create({
      ...thread,
      origin: undefined,
      startId: ThreadId.make('b'),
      cwd: '/old',
    })

    using db = new Database(filename)

    seedRoom(db, '/project', [a, b], 1)

    db.run(`INSERT INTO room_unread (thread_id, room, sequence, mentioned)
      VALUES ('b', 'room-api', 1, 0)`)

    const room = db.query('SELECT project FROM rooms')

    yield* catalog.storage.reconnect({
      id: a,
      path: '/first',
      project: '/project',
      nextPath: '/second',
      nextProject: '/moved',
    })

    expect(room.get()).toEqual({ project: '/project' })

    yield* catalog.storage.reconnect({ id: b, path: '/old', project: '/project', ...target })

    expect(room.get()).toEqual({ project: '/moved' })

    expect(db.query('SELECT thread_id, sequence FROM room_unread').all()).toEqual([
      { thread_id: 'b', sequence: 1 },
    ])

    expect(db.query('SELECT thread_id FROM room_members ORDER BY thread_id').all()).toEqual([
      { thread_id: 'a' },
      { thread_id: 'b' },
    ])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

test('keeps the old saved main project and its name without assigning a worktree', async () => {
  await Effect.gen(function* () {
    const { catalog, thread } = yield* startProject
    const id = yield* catalog.create({ ...thread, project: undefined })

    yield* catalog.storage.bindDirectory('/project', 'original')

    yield* catalog.renameProject('/project', 'Original')

    yield* catalog.storage.reconnect({
      id,
      path: '/project',
      project: null,
      nextPath: '/main',
      nextProject: null,
    })

    expect(Option.getOrThrow(yield* catalog.find(id))).toMatchObject({
      cwd: '/main',
      project: null,
    })

    expect(yield* catalog.storage.directory('/main')).toEqual(Option.some('original'))
    expect(yield* catalog.storage.directory('/project')).toEqual(Option.none())
    expect(yield* catalog.storage.entries).toEqual([])

    expect(yield* catalog.savedProjects).toEqual([
      { path: '/main', name: null },
      { path: '/project', name: 'Original' },
    ])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

test('rejects a stale checkout, worker, occupied target or shared source', async () => {
  await Effect.gen(function* () {
    const { catalog, id, worker, thread, request } = yield* checkout
    const { reconnect } = catalog.storage

    for (const change of [{ project: null }, { path: '/other' }, { id: worker }]) {
      expect(yield* reconnect({ ...request, ...change }).pipe(Effect.flip)).toMatchObject(rejected)
    }

    yield* catalog.create({ ...thread, origin: undefined, cwd: '/new' })

    expect(yield* reconnect(request).pipe(Effect.flip)).toMatchObject(rejected)

    yield* catalog.create({ ...thread, origin: undefined, cwd: '/old' })

    expect(yield* reconnect({ ...request, nextPath: '/free' }).pipe(Effect.flip)).toMatchObject(
      rejected,
    )

    expect(Option.getOrThrow(yield* catalog.find(id)).cwd).toBe('/old')
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

test('refuses a starting coordinator and paths reserved by reclaim or pending discard', async () => {
  await Effect.gen(function* () {
    const { catalog, reserve, thread } = yield* startProject
    const { id } = yield* reserve
    const request = { id, path: '/old', project: '/project', ...target }
    const move = catalog.storage.reconnect(request)

    yield* catalog.create({ ...thread, cwd: '/old', startId: id })

    expect(yield* Effect.flip(move)).toMatchObject(rejected)

    yield* catalog.starts.settle(id, null)

    yield* catalog.archives.recordReclaim(observed)

    expect(yield* Effect.flip(move)).toMatchObject(rejected)

    yield* catalog.archives.forgetReclaim('/old')

    const occupant = yield* catalog.create({ ...thread, cwd: '/new', origin: undefined })

    yield* catalog.deletions.remove(occupant, [{ id: occupant, sequence: 0 }], {
      path: '/new',
      project: '/project',
      losses: [],
      revision: null,
    })

    expect(yield* Effect.flip(move)).toMatchObject(rejected)

    yield* catalog.deletions.forgetDiscard('/new')

    yield* move

    expect(Option.getOrThrow(yield* catalog.find(id)).cwd).toBe('/new')
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

test('rolls back the family and automatic branch if moving the observed revision fails', async () => {
  await Effect.gen(function* () {
    const { filename, catalog, id, worker, request } = yield* checkout
    using db = new Database(filename)

    db.run(`CREATE TRIGGER reject_move BEFORE UPDATE ON worktree_revisions
      BEGIN SELECT RAISE(ABORT, 'refused'); END`)

    expect(yield* catalog.storage.reconnect(request).pipe(Effect.flip)).toMatchObject(rejected)
    expect(Option.getOrThrow(yield* catalog.find(id)).cwd).toBe('/old')
    expect(Option.getOrThrow(yield* catalog.find(worker)).cwd).toBe('/old')
    expect(Option.getOrThrow(yield* catalog.branches.find('/old')).owner).toBe(id)
    expect(yield* catalog.storage.latest('/old')).toEqual(Option.some(observed))
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

test('rejects a conflicting destination identity before registration or moving any family member', async () => {
  await Effect.gen(function* () {
    const { catalog, id, worker, request } = yield* checkout
    const { storage } = catalog

    yield* storage.bindDirectory('/project', 'source')

    yield* storage.bindDirectory('/moved', 'foreign')

    const register = Effect.die('The rejected destination must not be registered')

    expect(yield* storage.reconnect(request, register).pipe(Effect.flip)).toMatchObject(rejected)

    for (const member of [id, worker]) {
      expect(Option.getOrThrow(yield* catalog.find(member)).cwd).toBe('/old')
    }

    expect(yield* storage.directory('/project')).toEqual(Option.some('source'))
    expect(yield* storage.directory('/moved')).toEqual(Option.some('foreign'))
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

test('moves a failed startup binding without restarting it and reserves only the updated retry', async () => {
  await Effect.gen(function* () {
    const { catalog, thread } = yield* startProject
    const { starts, storage } = catalog

    const input = {
      inputId: thread.origin,
      project: thread.project,
      background: true as const,
      text: 'Start',
      model: thread.model,
      thinking: thread.thinking,
      speed: thread.speed,
      checkout: { _tag: 'Worktree' as const, path: '/old' },
    }

    const { id } = yield* starts
      .reserve(input)
      .pipe(Effect.filterOrFail((row) => row._tag === 'Start'))

    yield* catalog.create({ ...thread, cwd: '/old', startId: id })

    const move = storage.reconnect({ id, path: '/old', project: '/project', ...target })

    expect(yield* Effect.flip(move)).toMatchObject(rejected)

    yield* starts.settle(id, 'WorktreeConflict')

    yield* move

    expect(yield* starts.unfinished).toEqual([])
    expect(yield* starts.reserve(input)).toEqual({ _tag: 'Conflict', id })

    const retry = {
      ...input,
      project: '/moved',
      checkout: { _tag: 'Worktree' as const, path: '/new' },
    }

    expect(yield* starts.reserve(retry)).toEqual({ _tag: 'Start', id })
    expect(yield* starts.unfinished).toEqual([{ id, request: retry }])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})
