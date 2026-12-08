import { ThreadId } from '@harness/contracts/ids'
import { AttachmentId, InputAttachment } from '@harness/contracts/input-attachment'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Dialog } from 'effect/ui/kit'

import { GetThreadAttachment } from '../../queries/GetThreadAttachment.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { PreviewImage } from './Composer.ts'

export const SentImagesMessage = UiSchema.TaggedEnum({
  ClickedImage: { attachmentId: AttachmentId },
  RequestedCloseImage: {},
})

type Image = AsyncResult.AsyncResult<Blob, WorkspaceError> | undefined

type H = Html.H<typeof SentImagesMessage.Type>

const loaded = (image: Image) =>
  image !== undefined && AsyncResult.isSuccess(image) ? image.value : undefined

const thumbnail = (h: H, attachment: InputAttachment, image: Image) => {
  const blob = loaded(image)

  return h.button
    .key(attachment.id)
    .class('sent-image')
    .attrs({
      type: 'button',
      'aria-label': `Enlarge ${attachment.name}`,
      'aria-busy': `${image === undefined || AsyncResult.isInitial(image)}`,
    })
    .disabled(blob === undefined)
    .on('click', SentImagesMessage.ClickedImage({ attachmentId: attachment.id }))
    .children(blob !== undefined && h.img.attrs({ alt: '' }).onMount(PreviewImage({ file: blob })))
}

const enlargedImage = (h: H, attachment: InputAttachment | undefined, image: Image) => {
  const blob = loaded(image)

  return Dialog(h, {
    key: 'enlarged-image',
    props: { open: attachment !== undefined && blob !== undefined },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => SentImagesMessage.RequestedCloseImage(),
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div.class('dialog-host').children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('dialog-backdrop')),
          dialog.viewport(h.div.class('dialog-viewport')).children(
            attachment !== undefined &&
              blob !== undefined &&
              dialog
                .popup(h.div.class('image-dialog'))
                .attr('aria-label', attachment.name)
                .children(
                  dialog
                    .close(h.button.class('image-dialog-close'))
                    .attr('aria-label', 'Close image')
                    .children(
                      h.img
                        .key(attachment.id)
                        .attrs({ alt: attachment.name })
                        .onMount(PreviewImage({ file: blob })),
                    ),
                ),
          ),
        ),
      ),
  })
}

export const SentImagesNoDeps = Html.component({
  name: 'SentImages',
  props: Schema.Struct({ thread: ThreadId, attachments: Schema.Array(InputAttachment) }),
  model: Schema.Struct({ enlarged: Schema.NullOr(AttachmentId) }),
  message: SentImagesMessage,
  queries: {
    images: {
      queryMany: GetThreadAttachment,
      args: ({ props }) =>
        props.attachments.map(({ id }) => ({ id: props.thread, attachmentId: id })),
    },
  },
}).make({
  init: () => ({ enlarged: null }),
  update: {
    ClickedImage: ($, { attachmentId }) => $.evolve({ enlarged: attachmentId }),
    RequestedCloseImage: ($) => $.evolve({ enlarged: null }),
  },
  view: (h, { enlarged }) => {
    const image = (id: AttachmentId | null) =>
      h.queries.images.find(({ args }) => args.attachmentId === id)?.result

    return h.div.class('sent-images').children(
      h.props.attachments.map((attachment) => thumbnail(h, attachment, image(attachment.id))),
      enlargedImage(
        h,
        h.props.attachments.find(({ id }) => id === enlarged),
        image(enlarged),
      ),
    )
  },
})

export const SentImages = SentImagesNoDeps.pipe(
  Component.provide(GetThreadAttachment.layer.pipe(Layer.provide(WorkspaceClient.layer))),
)
