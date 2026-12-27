import { Effect } from 'effect'
import { UiSchema } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'

import { Caret } from '../composer-trigger.ts'
import { emptyMessage, MessageDraft } from '../message-draft.ts'
import { chipEditor } from './ChipEditor.ts'
import { composerRow, sendButton } from './Composer.ts'

const Message = UiSchema.TaggedEnum({
  Edited: { message: MessageDraft, caret: Caret },
  ChangedImages: {},
})

const images = document.body.hasAttribute('data-images')
  ? {
      images: [],
      uploadErrors: [],
      accepting: true,
      sending: false,
      add: () => Message.ChangedImages(),
      remove: () => Message.ChangedImages(),
      draggedIn: Message.ChangedImages(),
      draggedOut: Message.ChangedImages(),
    }
  : undefined

const Fixture = Html.component({
  name: 'ComposerRowWrapFixture',
  model: MessageDraft,
  message: Message,
}).make({
  init: () => emptyMessage,
  update: { Edited: (_, { message }) => message, ChangedImages: ($) => $.model },
  view: (h, message) =>
    h.form.class('composer').children(
      composerRow(
        h,
        images,
        chipEditor(h, {
          autofocusKey: 'wrap',
          message,
          placeholder: '',
          readOnly: false,
          edit: (edited, caret) => Message.Edited({ message: edited, caret }),
          moved: undefined,
          entered: undefined,
          images: undefined,
          drawer: undefined,
        }),
        [sendButton(h, { sending: false, disabled: false })],
      ),
    ),
})

BrowserHost.mountEffect(Fixture, {}, document.body).pipe(
  Effect.andThen(Effect.never),
  Effect.scoped,
  Effect.runFork,
)
