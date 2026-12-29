import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Effect, Layer, Schema } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, Scene, TestHost } from 'effect/ui/testing'

import { MessageFileLink } from './MessageFileLink.ts'
import { messageMarkdown } from './MessageMarkdown.ts'
import type { Origin } from './MessageMarkdown.ts'

const thread = ThreadId.make('chart')

const Reply = Html.component({
  name: 'Reply',
  props: Schema.Struct({
    text: Schema.String,
    scope: Schema.String,
    thread: Schema.optionalKey(ThreadId),
  }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: {},
  view: (h) => messageMarkdown(h, h.props.thread ?? thread, h.props.scope, h.props.text, 0),
})

const platform = Layer.merge(TestHost.layer(), FetchHttpClient.layer)

test('reuses an unchanged streaming reply without carrying file targets across threads', () => {
  const store = { lazy: undefined }

  const link = (id: ThreadId, text: string) => {
    const props = { thread: id, scope: 'streaming', text }
    const view = Reply.view({}, props, undefined, undefined, undefined, undefined, store)

    return Scene.children(view, MessageFileLink)[0]
  }

  const draft = '[source](./first.ts)'
  const first = link(thread, draft)

  expect(first?.props).toMatchObject({ thread: 'chart', path: './first.ts' })

  expect(link(thread, draft)).toBe(first)

  expect(link(thread, '[source](./next.ts)')?.props).toMatchObject({ path: './next.ts' })

  expect(link(ThreadId.make('other'), '[source](./next.ts)')?.props).toMatchObject({
    thread: 'other',
  })
})

test('keeps file labels and source positions without navigating the app or rewriting web links', async () => {
  const text = [
    '[Release report](file:///private/tmp/release.AB/report%20one.html)',
    'See src/app.ts:12:4-15. Also [the docs](./README.md#L24-L32).',
    'Use `notes.txt` but not `console.log`.',
    '[`same.ts`](https://example.org/same.ts) [blocked](javascript:alert(1))',
  ].join('\n\n')

  const files = Locator.className('message-file-link')
  const target = (path: string) => Locator.and(files, Locator.attr('title', path))

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Reply, { text, scope: '2' })

    yield* play.expect(files).toHaveCount(4)

    yield* play
      .expect(target('/private/tmp/release.AB/report one.html'))
      .toHaveText('Release report')

    yield* play.expect(target('src/app.ts:12:4')).toHaveText('src/app.ts:12:4-15')

    yield* play.expect(target('./README.md:24')).toHaveText('the docs')

    yield* play.expect(Locator.tag('a')).toHaveCount(1)

    yield* play.expect(Locator.tag('a')).toHaveAttribute('href', 'https://example.org/same.ts')
  }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise)
})

test('renders one display formula with its original indentation beside indented code', async () => {
  const formula = '$$\n    x^2 + y^2\n$$'
  const text = formula + '\n\n    $code$'

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Reply, { text, scope: '2' })
    const display = Locator.className('math-display')

    yield* play.expect(display).toHaveCount(1)

    yield* play.expect(Locator.inside(display, Locator.text(formula, { exact: true }))).toExist()

    yield* play.expect(Locator.tag('pre')).toHaveText('$code$')
  }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise)
})

test('preserves literal examples and switches only a saved Mermaid fence to a diagram', async () => {
  const sample = '[report](file:///tmp/sample.html) $x$'
  const chart = 'xychart-beta\n  bar [2, 4]'

  const text = [
    'The formula is $x_i + x_j$.',
    '```md',
    sample,
    '```',
    '```mermaid',
    chart,
    '```',
  ].join('\n')

  const diagram = Locator.className('mermaid-block')

  await Effect.gen(function* () {
    const draft = yield* HtmlPlay.make(Reply, { text, scope: 'streaming' })

    yield* draft.expect(Locator.tag('pre')).toHaveCount(2)

    yield* draft.expect(diagram).toBeAbsent()

    const saved = yield* HtmlPlay.make(Reply, { text, scope: '2' })

    yield* saved.expect(diagram).toHaveCount(1)

    yield* saved.expect(Locator.tag('pre')).toHaveText(sample)

    yield* saved.expect(Locator.className('math-source')).toHaveText('$x_i + x_j$')

    yield* saved.expect(Locator.className('message-file-link')).toBeAbsent()
  }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise)
})

const referenceCount = (text: string, origin: Origin) => {
  const Body = Html.component({
    name: 'Body',
    props: Schema.Struct({}),
    model: Schema.Struct({}),
    message: Schema.Never,
  }).make({
    init: () => ({}),
    update: {},
    view: (h) => messageMarkdown(h, thread, '2', text, 0, origin),
  })

  const view = Body.view({}, {}, undefined, undefined, undefined, undefined, { lazy: undefined })

  return Scene.children(view).length
}

test.each<[string, Origin, number]>([
  ['#790 - CSS app-region', 'Thread', 0],
  ['Built on a1b2c3d', 'Worker', 0],
  ['#790 - CSS app-region', 'GitHub', 1],
  ['acme/tool#790 and acme/tool@a1b2c3d', 'Thread', 2],
  ['[#790](https://github.com/acme/tool/issues/790)', 'Thread', 1],
])('links "%s" from %s as %i GitHub references', (text, origin, count) => {
  expect(referenceCount(text, origin)).toBe(count)
})

test('shows a bare reference as written and keeps the destination of an authored link', async () => {
  const url = 'https://github.com/acme/tool/pull/790'
  const text = `#790 - CSS app-region\n\n## [#790](${url})`
  const paragraph = Locator.tag('p')
  const link = HtmlLocator.role('link')

  const offline = Layer.merge(
    TestHost.layer(),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.never),
    ),
  )

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Reply, { text, scope: '2' })

    yield* play.expect(paragraph).toHaveText('#790 - CSS app-region')

    yield* play.expect(Locator.inside(paragraph, link)).toBeAbsent()

    yield* play.expect(link).toHaveCount(1)

    yield* play.expect(link).toHaveAttribute('href', url)
  }).pipe(Effect.scoped, Effect.provide(offline), Effect.runPromise)
})
