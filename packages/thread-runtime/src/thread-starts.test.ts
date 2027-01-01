import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { BunFileSystem } from '@effect/platform-bun'
import { InputId } from '@harness/contracts/ids'
import { Effect, Layer, Option } from 'effect'

import { makeCoordination } from './coordination.ts'
import { ThreadCatalog, threadCatalogLayer } from './thread-runtime.ts'
import { runScenario, startProject } from './thread-starts.fixture.ts'

const remoteRequest = (
  { project, model, thinking, speed }: Effect.Success<typeof startProject>['thread'],
  inputId: InputId,
) =>
  ({
    project,
    model,
    thinking,
    speed,
    inputId,
    text: 'Start',
    background: true,
    remoteProject: { owner: 'team', name: 'atlas' },
    checkout: {
      _tag: 'NewWorktree',
      base: 'next',
      fromRemote: true,
      source: { remote: 'origin', branch: 'next' },
    },
  }) as const

test('rejects a late synchronous insert and lets the reserved thread claim the origin', async () => {
  await Effect.gen(function* () {
    const { catalog, reserve, thread } = yield* startProject

    expect(yield* catalog.createdBy(thread.origin)).toEqual(Option.none())

    const { id } = yield* reserve
    const late = yield* catalog.create(thread).pipe(Effect.result)

    expect(late).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'ThreadCatalogError', operation: 'create' },
    })

    expect(yield* catalog.createdBy(thread.origin)).toEqual(Option.none())

    expect(yield* catalog.create({ ...thread, startId: id })).toBe(id)
    expect(yield* catalog.createdBy(thread.origin)).toEqual(Option.some(id))
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

test('an upgraded catalog replays an ungrouped request after its thread joined a group', () =>
  Effect.gen(function* () {
    const { catalog, filename, thread } = yield* startProject
    const { project, origin, model, thinking, speed } = thread
    const id = yield* catalog.create(thread)

    const request = {
      project,
      model,
      thinking,
      speed,
      inputId: origin,
      text: 'Start',
      checkout: { _tag: 'Current' },
    } as const

    yield* makeCoordination(filename).group({
      project,
      action: 'create',
      name: 'API',
      threads: [id],
    })

    yield* Effect.sync(() => {
      using db = new Database(filename)

      db.run('ALTER TABLE threads DROP COLUMN origin_group')
    })

    const context = yield* Layer.build(threadCatalogLayer(filename))
    const upgraded = yield* ThreadCatalog.pipe(Effect.provide(context))

    expect(yield* upgraded.starts.reserve(request)).toEqual({ _tag: 'Saved', id })

    expect((yield* makeCoordination(filename).get(project)).groups).toMatchObject([
      { name: 'API', threads: [id] },
    ])
  }).pipe(
    Effect.provide(BunFileSystem.layer),
    Effect.scoped,
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('upgrades a pre-node catalog for the first remote reservation without losing pending starts', () =>
  runScenario(
    Effect.gen(function* () {
      const { filename, reserve, thread } = yield* startProject
      const local = yield* reserve

      yield* Effect.sync(() => {
        using db = new Database(filename)

        db.run('DROP TABLE remote_thread_starts')
      })

      const context = yield* Layer.build(threadCatalogLayer(filename))
      const upgraded = yield* ThreadCatalog.pipe(Effect.provide(context))

      expect(yield* upgraded.starts.unfinished).toMatchObject([
        { id: local.id, request: { inputId: thread.origin, checkout: { _tag: 'Current' } } },
      ])

      const { id } = yield* upgraded.starts
        .reserve(remoteRequest(thread, InputId.make('remote-input')))
        .pipe(Effect.filterOrFail((result) => result._tag === 'Start'))

      expect(yield* upgraded.starts.remote(id)).toMatchObject({
        _tag: 'Some',
        value: { owner: 'team', name: 'atlas', head: null },
      })
    }),
  ))

test('rejects an exact remote retry after deleting the settled thread and reopening the catalog', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, thread } = yield* startProject
      const request = remoteRequest(thread, thread.origin)

      const { id } = yield* catalog.starts
        .reserve(request)
        .pipe(Effect.filterOrFail((result) => result._tag === 'Start'))

      yield* catalog.create({ ...thread, startId: id, cwd: '/worktrees/placed' })

      yield* catalog.starts.settle(id, null)

      expect(
        yield* catalog.deletions.remove(id, yield* catalog.deletions.snapshot(id), null),
      ).toEqual([id])

      const context = yield* Layer.build(threadCatalogLayer(filename))
      const reopened = yield* ThreadCatalog.pipe(Effect.provide(context))

      expect(yield* reopened.starts.reserve(request)).toEqual({ _tag: 'Conflict', id })
      expect(yield* reopened.createdBy(request.inputId)).toEqual(Option.none())
      expect(yield* reopened.starts.unfinished).toEqual([])
    }),
  ))
