import { ThreadId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'

import { FileRejections, uploadFailureText } from '../attachment-draft.ts'
import { withoutChips } from '../chip-text.ts'
import { Caret } from '../composer-trigger.ts'
import { ChipTarget, MessageDraft, withoutProjectChips } from '../message-draft.ts'
import { chipEditor, imageDropZone } from './ChipEditor.ts'
import { composerFrame, sendButton } from './Composer.ts'

const Draft = Schema.Struct({ message: MessageDraft, caret: Caret, rejected: FileRejections })

const Editor = Schema.Struct({ ...Draft.fields, moves: Schema.Int })

const Message = UiSchema.TaggedEnum({
  EditedDraft: Draft.fields,
  RemovedMention: {},
  MovedProject: {},
  MovedBack: {},
  SubmittedDraft: {},
})

const Events = UiSchema.TaggedEnum({ Submitted: Draft.fields })

const plan = {
  id: ThreadId.make('plan'),
  project: '/work',
  projectName: 'work',
  title: 'Release plan',
  provider: 'Codex' as const,
  status: 'Idle' as const,
  lastActivityAt: null,
  group: { id: 'ship', name: 'Shipping', icon: 'bolt' as const },
}

const mentionScope = { threads: [plan], project: '/work', from: null }
const submit = () => Message.SubmittedDraft()
const tail = document.body.hasAttribute('data-long') ? '\nrow'.repeat(60) : ''
const zone = document.body.hasAttribute('data-drop')

const Fixture = Html.component({
  name: 'ChipEditorFixture',
  model: Editor,
  message: Message,
  events: Events,
}).make({
  init: () => ({
    message: {
      text: `Check @src/a.ts 678${tail}`,
      mentions: [{ start: 6, end: 15, target: ChipTarget.File({ path: 'src/a.ts' }) }],
    },
    caret: null,
    moves: 0,
  }),
  update: {
    EditedDraft: ($, { message, caret, rejected = [] }) => $.evolve({ message, caret, rejected }),
    MovedProject: ($) =>
      $.evolve({
        message: withoutProjectChips($.model.message),
        moves: (moves) => moves + 1,
      }),
    MovedBack: ($) => $.evolve({ moves: (moves) => moves - 1 }),
    RemovedMention: ($) => $.evolve({ message: withoutChips($.model.message, () => true) }),
    SubmittedDraft: ($) => {
      const { message, caret } = $.model

      return $.emit(Events.Submitted({ message, caret }))
    },
  },
  view: (h, model) => {
    const frame = composerFrame(h, {
      label: 'Test',
      live: true,
      notice: uploadFailureText(model.rejected ?? []),
      drawer: undefined,
      submit,
      context: undefined,
      raised: [
        chipEditor(h, {
          autofocusKey: 'draft',
          mentionScope,
          message: model.message,
          placeholder: '',
          readOnly: false,
          historyScope: `${model.moves}`,
          edit: (message, caret, rejected) => Message.EditedDraft({ message, caret, rejected }),
          moved: undefined,
          entered: submit,
          images: zone ? [] : undefined,
          drawer: undefined,
        }),
        h.button
          .attrs({ type: 'button' })
          .on('click', Message.RemovedMention())
          .children('Remove mention'),
        h.button
          .attrs({ type: 'button' })
          .on('click', Message.MovedProject())
          .children('Move project'),
        h.button.attrs({ type: 'button' }).on('click', Message.MovedBack()).children('Move back'),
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
