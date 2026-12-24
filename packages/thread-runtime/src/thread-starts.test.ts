import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, Layer, Option } from 'effect'

import { makeCoordination } from './coordination.ts'
import { ThreadCatalog, threadCatalogLayer } from './thread-runtime.ts'
import { startProject } from './thread-starts.fixture.ts'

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
