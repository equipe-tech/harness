import { Command } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { pickedImages } from './attachment-draft.ts'
import type { PickedImage } from './attachment-draft.ts'
import { imageDropArea } from './components/Composer.ts'
import type { ImageControls } from './components/Composer.ts'
import { DraftImageViewer } from './components/DraftImageViewer.ts'
import { UploadImage } from './components/UploadImage.ts'
import { NewChatMessage } from './new-chat-state.ts'
import type { NewChatModel } from './new-chat-state.ts'
import { openableImage } from './replaced-images.ts'

export const uploadImages = (uploads: ReadonlyArray<PickedImage>) =>
  uploads.map(({ key, file }) =>
    UploadImage.make({ file }).pipe(
      Command.match({
        onSuccess: (attachment) => NewChatMessage.UploadedImage({ key, attachment }),
        onFailure: ({ reason }) => NewChatMessage.FailedImage({ key, reason }),
      }),
    ),
  )

export const newChatImageViewer = (h: Html.H<NewChatMessage>, model: NewChatModel) =>
  DraftImageViewer(h, {
    key: 'draft-image',
    props: openableImage(model, model.openedImage),
    onEmit: {
      Closed: () => NewChatMessage.ClosedImage(),
      Replaced: NewChatMessage.ReplacedImage,
    },
  })

export const chatImages = (h: Html.H<NewChatMessage>, model: NewChatModel, accepts: boolean) => {
  const images: ImageControls<typeof NewChatMessage.Type> = {
    images: model.images,
    uploadErrors: model.uploadErrors,
    sending: model.sending,
    accepting: accepts && !model.sending,
    add: (files) => NewChatMessage.AddedImages({ images: pickedImages(files) }),
    remove: (key) => NewChatMessage.RemovedImage({ key }),
    open: (key) => NewChatMessage.OpenedImage({ key }),
    draggedIn: NewChatMessage.DraggedFilesIn(),
  }

  const { area, overlay } = imageDropArea(h, h.div.class('new-chat-sheet'), {
    images,
    dragging: model.draggingFiles,
    draggedOut: NewChatMessage.DraggedFilesOut(),
  })

  return { images, area, overlay }
}
