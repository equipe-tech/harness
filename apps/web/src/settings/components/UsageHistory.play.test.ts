import { expect, test } from 'bun:test'

import type { UsageReport, UsageRequest } from '@harness/contracts/usage-report'
import { Effect, Layer } from 'effect'
import type { Scope } from 'effect'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { workspaceHttp, workspaceRequests } from '../../workspace-rpc.test-utils.ts'
import { UsageHistory } from './UsageHistory.ts'

const requests = workspaceRequests('GetUsageReport')

const tokens = (input: number, cacheRead: number, output: number) => ({
  input,
  cacheRead,
  cacheWrite: 0,
  output,
})

const report: UsageReport = {
  pricedAt: 1,
  entries: [
    {
      slot: 0,
      source: 'Harness',
      provider: 'Claude',
      model: 'claude-opus-5-6',
      project: '/work/harness',
      responses: 3,
      tokens: tokens(1000, 8000, 1000),
      cost: tokens(1, 0.5, 2),
    },
    {
      slot: 1,
      source: 'Outside',
      provider: 'Codex',
      model: 'local-model',
      project: '/work/notes',
      responses: 2,
      tokens: tokens(4000, 0, 1000),
    },
  ],
  sessions: [
    { source: 'Harness', providers: ['Claude'], count: 2 },
    { source: 'Outside', providers: ['Codex'], count: 1 },
  ],
}

const week: UsageReport = {
  ...report,
  entries: report.entries.slice(0, 1).map((entry) => ({ ...entry, model: 'week-only' })),
}

const start = (metric: 'Tokens' | 'Cost') =>
  Effect.gen(function* () {
    const asked: Array<UsageRequest> = []

    const client = workspaceHttp(requests).pipe(
      Layer.provide(
        requests.toLayer({
          GetUsageReport: (request) => {
            asked.push(request)

            return Effect.succeed(request.starts.length === 7 ? week : report)
          },
        }),
      ),
    )

    const play = yield* HtmlPlay.make(UsageHistory.pipe(Component.provide(client)), {
      now: new Date(2026, 11, 27, 15).getTime(),
      metric,
    })

    return { play, asked }
  })

const run = <A, E>(effect: Effect.Effect<A, E, TestHost.TestHost | Scope.Scope>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const row = (name: RegExp) => HtmlLocator.role('row', { name })

test('asks for thirty local days and filters every total by source', async () => {
  await run(
    Effect.gen(function* () {
      const { play, asked } = yield* start('Tokens')

      yield* play.expect(row(/claude-opus-5-6 66\.7% \$3\.50 10K/u)).toExist()

      expect(asked).toHaveLength(1)

      expect(asked[0]?.starts).toHaveLength(30)

      expect(asked[0]?.starts[0]).toBe(new Date(2026, 10, 28).getTime())

      expect(asked[0]?.end).toBe(new Date(2026, 11, 28).getTime())

      yield* play.click(HtmlLocator.role('combobox', { name: 'Source' }))

      yield* play.click(HtmlLocator.role('option', { name: 'Other apps' }))

      yield* play.expect(row(/local-model 100% No price 5K/u)).toExist()

      yield* play.expect(row(/claude-opus-5-6/u)).toBeAbsent()
    }),
  )
})

test('names the models that the estimated cost leaves out', async () => {
  await run(
    Effect.gen(function* () {
      const { play } = yield* start('Cost')

      yield* play.expect(row(/claude-opus-5-6 100% \$3\.50 10K/u)).toExist()

      yield* play.expect(row(/local-model No price 5K/u)).toExist()

      yield* play.expect(Locator.text('Not in the total: local-model. No public price.')).toExist()
    }),
  )
})

test('replaces the report when the period changes', async () => {
  await run(
    Effect.gen(function* () {
      const { play, asked } = yield* start('Tokens')

      yield* play.expect(row(/claude-opus-5-6/u)).toExist()

      yield* play.click(HtmlLocator.role('combobox', { name: 'Period' }))

      yield* play.click(HtmlLocator.role('option', { name: '7 days' }))

      yield* play.expect(row(/week-only/u)).toExist()

      yield* play.expect(row(/claude-opus-5-6/u)).toBeAbsent()

      expect(asked[1]).toEqual({
        starts: [
          new Date(2026, 11, 21).getTime(),
          new Date(2026, 11, 22).getTime(),
          new Date(2026, 11, 23).getTime(),
          new Date(2026, 11, 24).getTime(),
          new Date(2026, 11, 25).getTime(),
          new Date(2026, 11, 26).getTime(),
          new Date(2026, 11, 27).getTime(),
        ],
        end: new Date(2026, 11, 28).getTime(),
      })
    }),
  )
})
