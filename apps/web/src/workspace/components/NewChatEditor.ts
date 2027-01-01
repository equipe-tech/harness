import { InputId } from '@harness/contracts/ids'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import type { MentionScope } from '../mention-catalog.ts'
import { NewChatMessage } from '../new-chat-state.ts'
import type { NewChatModel } from '../new-chat-state.ts'
import { chipEditor } from './ChipEditor.ts'
import {
  acceptedImages,
  composerFrame,
  composerImages,
  composerRow,
  sendButton,
} from './Composer.ts'
import type { ImageControls } from './Composer.ts'
import { fieldDrawer, shownRow } from './ComposerDrawer.ts'
import type { Drawer } from './ComposerDrawer.ts'

type Editor<R> = {
  readonly images: ImageControls<NewChatMessage>
  readonly drawer?: Drawer<NewChatMessage> | undefined
  readonly mentionScope?: MentionScope | undefined
  readonly historyScope: string
  readonly notice: string | undefined
  readonly submits: boolean
  readonly disabled: boolean
  readonly context: View.Content<NewChatMessage, R>
}

const inputId = () => InputId.make(crypto.randomUUID())
const submit = () => NewChatMessage.SubmittedDraft({ newInputId: inputId() })

export const newChatComposer = <R>(
  h: Html.H<NewChatMessage>,
  { message, sending }: NewChatModel,
  { images, drawer, mentionScope, historyScope, notice, submits, disabled, context }: Editor<R>,
) =>
  composerFrame(h, {
    drawer,
    label: 'New chat',
    live: true,
    notice,
    submit: submits ? submit : undefined,
    raised: [
      composerImages(h, images),
      composerRow(
        h,
        images,
        chipEditor(h, {
          message,
          placeholder: 'Ask anything · @ mentions · / commands · $ skills',
          readOnly: sending,
          edit: (next, caret, rejected) =>
            NewChatMessage.EditedDraft({ message: next, caret, rejected }),
          moved: (caret) => NewChatMessage.MovedCaret({ caret }),
          entered: submits
            ? () => NewChatMessage.EnteredDraft({ newInputId: inputId(), shown: shownRow(drawer) })
            : undefined,
          images: acceptedImages(images),
          drawer: fieldDrawer(h, drawer),
          mentionScope,
          historyScope,
          autofocusKey: 'new-chat',
        }),
        [sendButton(h, { sending, disabled })],
      ),
    ],
    context,
  })
