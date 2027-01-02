import { Effect, Layer, Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'

import {
  addedImages,
  FileRejections,
  PickedImages,
  supportedPicks,
  uploadFailureText,
} from '../attachment-draft.ts'
import { Caret } from '../composer-trigger.ts'
import { editedChips } from '../image-chips.ts'
import { MessageDraft, withLengthNotice } from '../message-draft.ts'
import { blankDraft, ThreadDraft } from '../thread-draft.ts'
import { chipEditor, imageDropZone } from './ChipEditor.ts'

const Message = UiSchema.TaggedEnum({
  Edited: { message: MessageDraft, caret: Caret, rejected: FileRejections },
  Attached: { images: PickedImages, rejected: FileRejections },
})

const takesImages = !document.body.hasAttribute('data-text-model')
const answers = document.body.hasAttribute('data-answer')
const start = document.body.dataset['text'] ?? ''

const Fixture = Html.component({
  name: 'ChipEditorAttachmentsFixture',
  model: Schema.Struct({ draft: ThreadDraft }),
  message: Message,
}).make({
  init: () => ({ draft: { ...blankDraft, message: { text: start, mentions: [] } } }),
  update: {
    Edited: ($, { message, rejected }) =>
      $.evolve({ draft: editedChips($.model.draft, message, rejected).draft }),
    Attached: ($, { images, rejected }) =>
      $.evolve({ draft: addedImages($.model.draft, images, rejected).draft }),
  },
  view: (h, { draft }) =>
    h.div.attr(imageDropZone, '').children(
      h.h1.children('Zone'),
      h.ul.children(draft.images.map(({ key, file }) => h.li.key(key).children(file.name))),
      h.output.children(withLengthNotice(uploadFailureText(draft.uploadErrors), draft.message)),
      chipEditor(h, {
        autofocusKey: 'draft',
        message: draft.message,
        placeholder: '',
        readOnly: false,
        edit: (message, caret, rejected) => Message.Edited({ message, caret, rejected }),
        moved: undefined,
        entered: undefined,
        images: answers || !takesImages ? undefined : draft.images,
        attachments: answers
          ? undefined
          : {
              support: { count: draft.images.length, images: takesImages },
              add: (picked, rejected) =>
                Message.Attached(supportedPicks(picked, rejected, takesImages)),
            },
        drawer: undefined,
      }),
    ),
})

BrowserHost.mount(Fixture, {}, document.body).pipe(Layer.launch, Effect.runFork)
