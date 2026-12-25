import { Effect, Layer, Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'

import { tokenizingWorker } from '../code-highlight.fixture.ts'
import { CodeHighlighter, makeCodeHighlighter } from '../code-highlight.ts'
import { CodeBlock } from './CodeBlock.ts'

const { body } = document
const held = body.hasAttribute('data-hold')
const earlier = body.dataset['earlier']
const posted: Array<string> = []
const replies: Array<() => void> = []

const worker = () =>
  tokenizingWorker(({ input, reply }) => {
    posted.push(...input.sources)

    body.dataset['posted'] = JSON.stringify(posted)

    if (held) {
      replies.push(reply)
    } else {
      reply()
    }
  })

document.addEventListener('reply', () => replies.shift()?.())

const DraftMessage = UiSchema.TaggedEnum({ ChangedCode: { value: Schema.String } })

const Draft = Html.component({
  name: 'Draft',
  model: Schema.Struct({ code: Schema.String }),
  message: DraftMessage,
}).make({
  init: () => ({ code: body.dataset['code'] ?? `"${'x'.repeat(100)}"` }),
  update: { ChangedCode: ($, { value }) => $.evolve({ code: value }) },
  view: (h, { code }) =>
    h.div.children(
      earlier !== undefined &&
        CodeBlock(h, { key: 'earlier', props: { language: 'js', code: earlier } }),
      CodeBlock(h, { key: 'code', props: { language: 'js', code } }),
      h.textarea.on('input', ({ value }) => DraftMessage.ChangedCode({ value })),
    ),
})

BrowserHost.mount(Draft, {}, body).pipe(
  Layer.provide(Layer.succeed(CodeHighlighter, makeCodeHighlighter(worker))),
  Layer.launch,
  Effect.runFork,
)
