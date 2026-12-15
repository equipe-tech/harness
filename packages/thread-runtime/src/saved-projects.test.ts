import { expect, test } from 'bun:test'

import { Effect, Option } from 'effect'

import { startProject } from './thread-starts.fixture.ts'

const pending = Effect.gen(function* () {
  const { catalog, reserve, thread } = yield* startProject
  const { id } = yield* reserve

  return { catalog, reserve, thread, id }
})

test('keeps the project listed while a chat waits for checkout', async () => {
  await Effect.gen(function* () {
    const { catalog, id } = yield* pending

    expect(yield* catalog.find(id)).toEqual(Option.none())

    const removal = yield* catalog.removeProject('/project', 1).pipe(Effect.result)

    expect(removal).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ThreadSettingsOpenRun' } })
    expect(yield* catalog.projects).toEqual(['/project'])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

const placed = Effect.gen(function* () {
  const start = yield* pending

  yield* start.catalog.create({ ...start.thread, startId: start.id })

  return start
})

test.each([
  ['before checkout', pending],
  ['after checkout', placed],
] as const)(
  'blocks project removal when a chat fails %s and keeps it available for retry',
  async (_, setup) => {
    await Effect.gen(function* () {
      const { catalog, id, reserve } = yield* setup

      yield* catalog.starts.settle(id, 'InvalidSettings')

      const removal = yield* catalog.removeProject('/project', 1).pipe(Effect.result)

      expect(removal).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ProjectHasFailedStart' } })
      expect(yield* catalog.projects).toEqual(['/project'])
      expect(yield* catalog.deletions.failedStart(id)).toBe(true)
      expect(yield* reserve).toEqual({ _tag: 'Start', id })
    }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
  },
)
