import { Effect, Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'

import { withoutChips } from '../chip-text.ts'
import { Caret } from '../composer-trigger.ts'
import { ChipTarget, MessageDraft } from '../message-draft.ts'
import { chipEditor, imageDropZone } from './ChipEditor.ts'
import { composerFrame, sendButton } from './Composer.ts'

const Draft = Schema.Struct({ message: MessageDraft, caret: Caret })

const Message = UiSchema.TaggedEnum({
  EditedDraft: Draft.fields,
  RemovedMention: {},
  SubmittedDraft: {},
  Dragged: {},
})

const Events = UiSchema.TaggedEnum({ Submitted: Draft.fields })
const submit = () => Message.SubmittedDraft()
const tail = document.body.hasAttribute('data-long') ? '\nrow'.repeat(60) : ''
const zone = document.body.hasAttribute('data-drop')
const drop = { draggedIn: Message.Dragged(), draggedOut: Message.Dragged() }

const Fixture = Html.component({
  name: 'ChipEditorFixture',
  model: Draft,
  message: Message,
  events: Events,
}).make({
  init: () => ({
    message: {
      text: `Check @src/a.ts 678${tail}`,
      mentions: [{ start: 6, end: 15, target: ChipTarget.File({ path: 'src/a.ts' }) }],
    },
    caret: null,
  }),
  update: {
    EditedDraft: (_, { message, caret }) => ({ message, caret }),
    RemovedMention: ($) => $.evolve({ message: withoutChips($.model.message, () => true) }),
    SubmittedDraft: ($) => $.emit(Events.Submitted($.model)),
    Dragged: ($) => $.model,
  },
  view: (h, model) => {
    const frame = composerFrame(h, {
      label: 'Test',
      live: true,
      notice: undefined,
      drawer: undefined,
      submit,
      context: undefined,
      raised: [
        chipEditor(h, {
          autofocusKey: 'draft',
          message: model.message,
          placeholder: '',
          readOnly: false,
          edit: (message, caret) => Message.EditedDraft({ message, caret }),
          moved: undefined,
          submit,
          drop: zone ? drop : undefined,
          drawer: undefined,
        }),
        h.button
          .attrs({ type: 'button' })
          .on('click', Message.RemovedMention())
          .children('Remove mention'),
        sendButton(h, { sending: false, disabled: false }),
      ],
    })

    return zone ? h.div.attr(imageDropZone, '').children(h.h1.children('Zone'), frame) : frame
  },
})

Effect.gen(function* () {
  const container = document.querySelector('main') ?? document.body

  yield* BrowserHost.mountEffect(Fixture, {}, container, {
    onEmit: (detail) => document.dispatchEvent(new CustomEvent('submitted', { detail })),
  })

  yield* Effect.never
}).pipe(Effect.scoped, Effect.runFork)
