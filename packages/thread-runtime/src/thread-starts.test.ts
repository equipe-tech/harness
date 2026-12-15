import { expect, test } from 'bun:test'

import { Effect, Option } from 'effect'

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
