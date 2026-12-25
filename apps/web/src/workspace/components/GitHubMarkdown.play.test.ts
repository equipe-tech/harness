import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Effect, Layer, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { Html } from 'effect/ui/html'
import { HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { remarkBody } from './GitHubMarkdown.ts'

const Remark = Html.component({
  name: 'Remark',
  props: Schema.Struct({ text: Schema.String }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: {},
  view: (h) => remarkBody(h, ThreadId.make('alpha'), 'remark', h.props.text),
})

const platform = Layer.merge(TestHost.layer(), FetchHttpClient.layer)

test('never turns a path in GitHub content into a local file', async () => {
  const text = [
    '![native](./assets/private.png)',
    '<img src="/tmp/private.png" alt="converted">',
    '[notes](./notes.md) and src/app.ts:12',
    '![remote](https://example.org/shot.png)',
  ].join('\n\n')

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Remark, { text })

    yield* play.expect(Locator.className('message-file-link')).toHaveCount(0)

    yield* play.expect(Locator.text('native')).toExist()

    yield* play.expect(Locator.text('converted')).toExist()

    yield* play.expect(Locator.tag('a')).toHaveCount(1)

    yield* play.expect(Locator.tag('a')).toHaveAttribute('href', 'https://example.org/shot.png')
  }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise)
})
