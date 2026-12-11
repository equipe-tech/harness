import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { threadDetail } from '../../app-scene.test-utils.ts'
import { threadTitleBar } from './ThreadTitleBar.ts'
import { ThreadUsage } from './ThreadUsage.ts'

const Header = Html.component({
  name: 'UsageHeader',
  props: ThreadDetail,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.header.children(
      threadTitleBar(h, { title: h.props.title, detail: h.props, summary: undefined }),
    ),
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

    yield* play.expect(Locator.text('Quota')).toBeAbsent()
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

test('opens the context meter to show estimated tokens against the compaction window', async () => {
  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(ThreadUsage, {
      running: true,
      meters: { context: 14, contextSize: { tokens: 28_000, window: 200_000 } },
    })

    yield* play.click(HtmlLocator.role('button', { name: /Context/u }))

    yield* play.expect(Locator.text('28k / 200k')).toExist()
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})
