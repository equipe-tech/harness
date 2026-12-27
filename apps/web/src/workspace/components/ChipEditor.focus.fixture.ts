import { Effect, Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'

import { ComposerField, FocusComposer } from '../composer-field.ts'
import { emptyMessage } from '../message-draft.ts'
import { chipEditor } from './ChipEditor.ts'

const Message = UiSchema.TaggedEnum({ Requested: {}, Swapped: {} })

const Fixture = Html.component({
  name: 'ChipEditorFocusFixture',
  model: Schema.Struct({ retained: Schema.Boolean }),
  message: Message,
}).make({
  init: () => ({ retained: false }),
  update: {
    Requested: ($) => $.run(FocusComposer.make({})),
    Swapped: ($) => $.evolve({ retained: !$.model.retained }),
  },
  view: (h, { retained }) =>
    h.div.children(
      chipEditor(h, {
        autofocusKey: 'thread',
        ...(!retained && { ref: ComposerField }),
        message: emptyMessage,
        placeholder: '',
        readOnly: retained,
        edit: undefined,
        moved: undefined,
        entered: undefined,
        images: undefined,
        drawer: undefined,
      }),
      h.button
        .attrs({ type: 'button', id: 'request' })
        .on('click', Message.Requested())
        .children('Request'),
      h.button
        .attrs({ type: 'button', id: 'swap' })
        .on('click', Message.Swapped())
        .children(retained ? 'Retained' : 'Live'),
      h.input.attrs({ 'aria-label': 'Elsewhere' }),
    ),
})

BrowserHost.mountEffect(Fixture, {}, document.body).pipe(
  Effect.andThen(Effect.never),
  Effect.scoped,
  Effect.runFork,
)
