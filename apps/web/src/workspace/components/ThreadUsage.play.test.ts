import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { threadDetail } from '../../app-scene.test-utils.ts'
import { threadUsage } from './ThreadUsage.ts'

const Header = Html.component({
  name: 'UsageHeader',
  props: ThreadDetail,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => h.header.children(threadUsage(h, h.props)),
})

const saved = threadDetail({
  id: ThreadId.make('saved'),
  title: 'Review',
  provider: 'Codex',
  project: '/workspace',
  projectName: 'Workspace',
  status: 'Idle',
  lastActivityAt: null,
})

test('opens saved run usage from the title bar without context or quota meters', async () => {
  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Header, {
      ...saved,
      runUsage: { inputTokens: 400, outputTokens: 70, cacheReadTokens: 300, cacheWriteTokens: 20 },
    })

    yield* play.click(HtmlLocator.role('button', { name: 'Usage' }))

    yield* play.expect(Locator.text('300 · 75%')).toExist()

    yield* play.expect(Locator.text('Context')).toBeAbsent()

    yield* play.expect(Locator.text(/^Quota/u)).toBeAbsent()
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})

test('opens the quota period and reset when quota is the only reading', async () => {
  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Header, {
      ...saved,
      meters: {
        quota: { window: 'seven_day', usedPercent: 61, observedAt: 1, resetsAt: 4_102_444_800_000 },
      },
    })

    yield* play.click(HtmlLocator.role('button', { name: 'Usage' }))

    yield* play.expect(Locator.text('Quota · 7d')).toExist()

    yield* play.expect(Locator.text('61% used')).toExist()

    yield* play.expect(Locator.text(/^Resets/u)).toExist()
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})

test('shows measured latency without implying the provider reported zero tokens', async () => {
  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Header, { ...saved, runUsage: { timeToFirstTokenMs: 355 } })

    yield* play.click(HtmlLocator.role('button', { name: 'Usage' }))

    yield* play.expect(Locator.text('355ms')).toExist()

    yield* play.expect(Locator.text('Input')).toBeAbsent()

    yield* play.expect(Locator.text('Generation')).toBeAbsent()
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})
