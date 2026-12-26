import { Effect } from 'effect'
import { UiSchema } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'

import { Caret } from '../composer-trigger.ts'
import { emptyMessage, MessageDraft } from '../message-draft.ts'
import { chipEditor } from './ChipEditor.ts'
import { composerRow, sendButton } from './Composer.ts'

const Message = UiSchema.TaggedEnum({ Edited: { message: MessageDraft, caret: Caret } })

const Fixture = Html.component({
  name: 'ComposerRowWrapFixture',
  model: MessageDraft,
  message: Message,
}).make({
  init: () => emptyMessage,
  update: { Edited: (_, { message }) => message },
  view: (h, message) =>
    h.form.class('composer').children(
      composerRow(
        h,
        undefined,
        chipEditor(h, {
          autofocusKey: 'wrap',
          message,
          placeholder: '',
          readOnly: false,
          edit: (edited, caret) => Message.Edited({ message: edited, caret }),
          moved: undefined,
          submit: undefined,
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
