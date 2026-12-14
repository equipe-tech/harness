import { Effect, Layer, Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'

import { CodeBlock, CodeWraps } from './CodeBlock.ts'
import { MermaidBlock } from './MermaidBlock.ts'

const props = { block: 'message:0', code: document.body.textContent }
const draft = document.body.dataset['draft']
const ReplyMessage = UiSchema.TaggedEnum({ SavedReply: {} })

const Reply = Html.component({
  name: 'Reply',
  model: Schema.Struct({ saved: Schema.Boolean }),
  message: ReplyMessage,
}).make({
  init: () => ({ saved: false }),
  update: { SavedReply: ($) => $.evolve({ saved: true }) },
  view: (h, model) =>
    CodeWraps(h, {
      key: 'thread',
      view: () =>
        model.saved
          ? MermaidBlock(h, { key: 'saved', props })
          : h.div.children(
              CodeBlock(h, {
                key: 'draft',
                props: { block: props.block, language: 'Mermaid', code: draft ?? '' },
              }),
              h.button.attr('id', 'save').on('click', ReplyMessage.SavedReply()).children('Save'),
            ),
    }),
})

document.addEventListener('securitypolicyviolation', (event) => {
  document.body.dataset['violation'] = event.violatedDirective
})

document.body.replaceChildren()

const fixture =
  draft === undefined
    ? BrowserHost.mount(MermaidBlock, props, document.body)
    : BrowserHost.mount(Reply, {}, document.body)

fixture.pipe(Layer.launch, Effect.runFork)
