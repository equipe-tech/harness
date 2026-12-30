import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ModelUsage } from '@harness/contracts/thread-event'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'

import { threadDatabaseReader } from '../../../packages/agent-loop/src/thread-database.ts'
import { readObserverReport } from './observer-usage.ts'
import { createThread, runTimed, threadProject } from './scenario.test-utils.ts'
import { readUsageReport, refreshUsageIndex } from './usage-history.ts'
import { makeUsageIndex } from './usage-index.ts'

const runId = RunId.make('run')
const rates = { input: 1, output: 10, cacheRead: 0.1, cacheWrite: 1, cacheWriteHour: 2 }

const prices = {
  sol: [{ above: 0, standard: rates }],
  'claude-low': [{ above: 0, standard: rates }],
}

const nothing = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

test('reports what the observer and the approved decisions add to a session with its workers and to all Harness work', () =>
  runTimed(
    Effect.gen(function* () {
      const { database, cwd: project, id: thread } = yield* threadProject
      const other = yield* createThread(database, project)
      const worker = ThreadId.make('worker')
      const catalog = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
      const index = yield* makeUsageIndex(`${database}.usage`)
      const refresh = refreshUsageIndex(index, { database, folders: [] })

      yield* catalog.prepareWorker(worker, thread)

      const respond = (
        id: ThreadId,
        at: number,
        usage: Partial<ModelUsage>,
        decisionCharacters?: number,
      ) =>
        TestClock.setTime(at).pipe(
          Effect.andThen(
            store.append(id, {
              _tag: 'ResponseEnded',
              runId,
              responseId: ResponseId.make(`${id}-${at}`),
              model: 'sol',
              usage: { ...nothing, ...usage },
              promptCharacters: 0,
              ...(decisionCharacters !== undefined && { decisionCharacters }),
            }),
          ),
        )

      const observed = (id: ThreadId, at: number, usage: Partial<ModelUsage> | null) =>
        catalog.decisions.observed({
          id: `${id}-${at}`,
          thread: id,
          project,
          model: 'claude-low',
          thinking: 'low',
          outcome: usage ? 'Nothing' : 'Failed',
          askedAt: at - 400,
          at,
          duration: 10,
          usage: usage && { ...nothing, ...usage },
        })

      yield* respond(thread, 100, { input: 9000 })

      yield* respond(thread, 1000, { input: 100, output: 10, cacheRead: 800, cacheWrite: 100 }, 400)

      yield* respond(worker, 1100, { input: 500 })

      yield* respond(other, 1200, { input: 2000 })

      yield* observed(thread, 1300, { input: 200, output: 20 })

      yield* index.savePrices(0, prices)

      yield* refresh

      yield* observed(other, 1400, { input: 300 })

      yield* observed(thread, 1500, null)

      yield* refresh

      yield* refresh

      const report = (id: ThreadId | null) =>
        readObserverReport(index, id).pipe(Effect.provide(threadDatabaseReader(database)))

      expect(yield* report(thread)).toEqual({
        since: 900,
        unmeasured: 1,
        outcomes: [
          { outcome: 'Failed', count: 1 },
          { outcome: 'Nothing', count: 1 },
        ],
        reviews: [],
        observer: {
          responses: 1,
          tokens: { input: 200, output: 20, cacheRead: 0, cacheWrite: 0 },
          cost: { input: 200, output: 200, cacheRead: 0, cacheWrite: 0 },
        },
        guidance: {
          responses: 1,
          tokens: { input: 10, output: 0, cacheRead: 80, cacheWrite: 10 },
          cost: { input: 10, output: 0, cacheRead: 8, cacheWrite: 10 },
        },
        total: {
          responses: 3,
          tokens: { input: 800, output: 30, cacheRead: 800, cacheWrite: 100 },
          cost: { input: 800, output: 300, cacheRead: 80, cacheWrite: 100 },
        },
      })

      expect(yield* report(null)).toMatchObject({
        since: 900,
        observer: { responses: 2, tokens: { input: 500, output: 20 } },
        guidance: { responses: 1, tokens: { cacheRead: 80 } },
        total: { responses: 5, tokens: { input: 3100, output: 30 } },
      })

      const usage = yield* readUsageReport(index, { starts: [0], end: 5000 })

      expect(
        usage.entries.map(({ model, observer, responses }) => [model, observer, responses]),
      ).toEqual([
        ['claude-low', true, 2],
        ['sol', undefined, 4],
      ])

      expect(usage.sessions).toEqual([{ source: 'Harness', providers: ['Codex'], count: 3 }])
    }).pipe(Effect.provide(BunServices.layer)),
  ).pipe(Effect.runPromise))

const guided = Effect.fnUntraced(function* (
  table: Parameters<Effect.Success<ReturnType<typeof makeUsageIndex>>['savePrices']>[1],
) {
  const { database, id: thread } = yield* threadProject
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
  const index = yield* makeUsageIndex(`${database}.usage`)

  yield* TestClock.setTime(1000)

  yield* store.append(thread, {
    _tag: 'ResponseEnded',
    runId,
    responseId: ResponseId.make('guided'),
    model: 'sol',
    usage: { input: 100, output: 0, cacheRead: 800, cacheWrite: 100 },
    promptCharacters: 0,
    decisionCharacters: 400,
  })

  yield* index.savePrices(0, table)

  yield* refreshUsageIndex(index, { database, folders: [] })

  return yield* readObserverReport(index, thread).pipe(
    Effect.provide(threadDatabaseReader(database)),
  )
})

test('counts approved decisions in a thread that has no review yet', async () => {
  const report = await Effect.runPromise(
    runTimed(guided(prices).pipe(Effect.provide(BunServices.layer))),
  )

  expect(report).toMatchObject({
    since: 1000,
    observer: { responses: 0 },
    guidance: { responses: 1, tokens: { input: 10, cacheRead: 80, cacheWrite: 10 } },
    total: { responses: 1, tokens: { input: 100, cacheRead: 800, cacheWrite: 100 } },
  })
})

test('prices approved decisions at the tier of the whole prompt, not of their own tokens', async () => {
  const long = { ...rates, input: 3, cacheRead: 2, cacheWrite: 3 }

  const tiers = [
    { above: 500, standard: long },
    { above: 0, standard: rates },
  ]

  const { guidance } = await Effect.runPromise(
    runTimed(guided({ sol: tiers }).pipe(Effect.provide(BunServices.layer))),
  )

  expect(guidance).toEqual({
    responses: 1,
    tokens: { input: 10, output: 0, cacheRead: 80, cacheWrite: 10 },
    cost: { input: 30, output: 0, cacheRead: 160, cacheWrite: 30 },
  })
})
