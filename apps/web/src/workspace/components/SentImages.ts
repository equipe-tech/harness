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
import { mentionChip, mentionThumbnail } from './MentionChip.ts'
import { PreviewImage } from './PreviewImage.ts'

const SentImagesMessage = UiSchema.TaggedEnum({
  ClickedImage: { attachmentId: AttachmentId },
  RequestedCloseImage: {},
  LoadedImage: { occurrence: Schema.String },
  FailedImage: { occurrence: Schema.String },
})

const ImageLoad = Schema.Literals(['Loaded', 'Failed'])

type Image = AsyncResult.AsyncResult<Blob, WorkspaceError> | undefined

type H = Html.H<typeof SentImagesMessage.Type>

const loaded = (image: Image) =>
  image !== undefined && AsyncResult.isSuccess(image) ? image.value : undefined

const thumbnail = (
  h: H,
  attachment: InputAttachment,
  occurrence: string,
  image: Image,
  load: typeof ImageLoad.Type | undefined,
) => {
  const blob = loaded(image)
  const { id: attachmentId } = attachment

  if (load === 'Failed' || (image !== undefined && AsyncResult.isFailure(image))) {
    return h.span
      .key(occurrence)
      .class('sent-image sent-image-unavailable')
      .children(attachment.name)
  }

  return h.button
    .key(occurrence)
    .class('sent-image')
    .attrs({
      type: 'button',
      'aria-label': `Enlarge ${attachment.name}`,
      'aria-busy': `${load === undefined}`,
    })
    .disabled(load === undefined)
    .on('click', SentImagesMessage.ClickedImage({ attachmentId }))
    .children(
      blob !== undefined &&
        h.img
          .attrs({ alt: '' })
          .on('load', SentImagesMessage.LoadedImage({ occurrence }))
          .on('error', SentImagesMessage.FailedImage({ occurrence }))
          .onMount(PreviewImage({ file: blob })),
    )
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
  model: Schema.Struct({
    enlarged: Schema.NullOr(AttachmentId),
    loads: Schema.Record(Schema.String, ImageLoad),
  }),
  message: SentImagesMessage,
  queries: {
    images: {
      queryMany: GetThreadAttachment,
      args: ({ props }) =>
        props.attachments.map(({ id }) => ({ id: props.thread, attachmentId: id })),
    },
  },
}).make({
  init: () => ({ enlarged: null, loads: {} }),
  update: {
    ClickedImage: ($, { attachmentId }) => $.evolve({ enlarged: attachmentId }),
    RequestedCloseImage: ($) => $.evolve({ enlarged: null }),
    LoadedImage: ($, { occurrence }) =>
      $.evolve({ loads: (loads) => ({ ...loads, [occurrence]: 'Loaded' }) }),
    FailedImage: ($, { occurrence }) =>
      $.evolve({ loads: (loads) => ({ ...loads, [occurrence]: 'Failed' }) }),
  },
  view: (h, { enlarged, loads }) => {
    const image = (id: AttachmentId | null) =>
      h.queries.images.find(({ args }) => args.attachmentId === id)?.result

    return h.div.class('sent-images').children(
      h.props.attachments.map((attachment, index) => {
        const occurrence = `${index}:${attachment.id}`

        return thumbnail(h, attachment, occurrence, image(attachment.id), loads[occurrence])
      }),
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

const SentImageMentionMessage = UiSchema.TaggedEnum({ FailedImage: {} })

export const SentImageMentionNoDeps = Html.component({
  name: 'SentImageMention',
  props: Schema.Struct({ thread: ThreadId, attachmentId: AttachmentId, label: Schema.String }),
  model: Schema.Struct({ failed: Schema.Boolean }),
  message: SentImageMentionMessage,
  queries: {
    image: {
      query: GetThreadAttachment,
      dropPrevious: true,
      args: ({ props }) => ({ id: props.thread, attachmentId: props.attachmentId }),
    },
  },
}).make({
  init: () => ({ failed: false }),
  update: { FailedImage: ($) => $.evolve({ failed: true }) },
  view: (h, { failed }) =>
    mentionChip(
      h,
      mentionThumbnail(
        h,
        failed ? undefined : loaded(h.queries.image),
        SentImageMentionMessage.FailedImage(),
      ),
      h.props.label,
    ),
})

export const SentImageMention = SentImageMentionNoDeps.pipe(
  Component.provide(GetThreadAttachment.layer.pipe(Layer.provide(WorkspaceClient.layer))),
)
