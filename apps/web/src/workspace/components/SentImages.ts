import { ThreadId } from '@harness/contracts/ids'
import { AttachmentId, DeliveredAttachment } from '@harness/contracts/input-attachment'
import type { InputAttachment } from '@harness/contracts/input-attachment'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component, Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { dialogFrame } from '#components/DialogFrame'

import { GetThreadAttachment } from '../../queries/GetThreadAttachment.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { PinchOpen } from '../zoom-gesture.ts'
import { GrowFrom } from './GrowFrom.ts'
import { imageMosaic } from './ImageMosaic.ts'
import { mentionChip, mentionThumbnail } from './MentionChip.ts'
import { PreviewImage } from './PreviewImage.ts'
import { ZoomViewer } from './ZoomViewer.ts'

const SentImagesMessage = UiSchema.TaggedEnum({
  ClickedImage: { occurrence: Schema.String },
  PinchedImage: { occurrence: Schema.String },
  RequestedCloseImage: {},
  ClickedMore: {},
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

  if (load === 'Failed' || (image !== undefined && AsyncResult.isFailure(image))) {
    return h.span
      .key(occurrence)
      .class('sent-image sent-image-unavailable')
      .children(attachment.name)
  }

  return h.button
    .key(occurrence)
    .id(h.id(occurrence))
    .class('sent-image')
    .attrs({
      type: 'button',
      'aria-label': `Enlarge ${attachment.name}`,
      'aria-busy': `${load === undefined}`,
      'data-image-wait': '',
    })
    .disabled(load === undefined)
    .on('click', SentImagesMessage.ClickedImage({ occurrence }))
    .onMount(PinchOpen().pipe(Mount.map(() => SentImagesMessage.PinchedImage({ occurrence }))))
    .children(
      blob !== undefined &&
        h.img
          .attrs({ alt: '' })
          .on('load', SentImagesMessage.LoadedImage({ occurrence }))
          .on('error', SentImagesMessage.FailedImage({ occurrence }))
          .onMount(PreviewImage({ file: blob })),
      imageMosaic(h),
    )
}

const enlargedImage = (
  h: H,
  occurrence: string | null,
  attachment: InputAttachment | undefined,
  image: Image,
) => {
  const blob = loaded(image)

  return dialogFrame(h, {
    key: 'enlarged-image',
    open: attachment !== undefined && blob !== undefined,
    closed: SentImagesMessage.RequestedCloseImage(),
    viewportClass: 'image-viewport',
    popup: (dialog) =>
      attachment !== undefined &&
      blob !== undefined &&
      dialog
        .popup(h.div.class('image-dialog'))
        .attr('aria-label', attachment.name)
        .onMount(GrowFrom({ origin: h.id(occurrence ?? '') }))
        .children(
          ZoomViewer(h, {
            key: 'viewer',
            props: { label: attachment.name, bare: true },
            onEmit: { PressedOutside: () => SentImagesMessage.RequestedCloseImage() },
            slots: {
              tools: undefined,
              content: dialog
                .initialFocus(dialog.close(h.button.class('image-dialog-close')))
                .attr('aria-label', 'Close image')
                .children(
                  h.img
                    .key(attachment.id)
                    .attrs({ alt: attachment.name })
                    .onMount(PreviewImage({ file: blob })),
                ),
            },
          }),
        ),
  })
}

const compactLimit = 4

const SentImagesProps = Schema.Struct({
  thread: ThreadId,
  attachments: Schema.Array(DeliveredAttachment),
  compact: Schema.optionalKey(Schema.Boolean),
})

const occurrences = ({ attachments }: typeof SentImagesProps.Type) =>
  attachments.map((attachment, index) => ({
    attachment,
    occurrence: `${index}:${attachment.id}`,
  }))

const listedImages = (props: typeof SentImagesProps.Type, all: boolean) =>
  props.compact && !all ? occurrences(props).slice(-compactLimit) : occurrences(props)

const openedImage = (props: typeof SentImagesProps.Type, enlarged: string | null) =>
  occurrences(props).find(({ occurrence }) => occurrence === enlarged)

const readImages = (
  props: typeof SentImagesProps.Type,
  { all, enlarged }: { readonly all: boolean; readonly enlarged: string | null },
) => {
  const listed = listedImages(props, all)
  const opened = openedImage(props, enlarged)

  return opened === undefined || listed.some(({ occurrence }) => occurrence === enlarged)
    ? listed
    : [opened, ...listed]
}

export const SentImagesNoDeps = Html.component({
  name: 'SentImages',
  props: SentImagesProps,
  model: Schema.Struct({
    all: Schema.Boolean,
    enlarged: Schema.NullOr(Schema.String),
    loads: Schema.Record(Schema.String, ImageLoad),
  }),
  message: SentImagesMessage,
  queries: {
    images: {
      queryMany: GetThreadAttachment,
      args: ({ props, model }) =>
        readImages(props, model).map(({ attachment: { id, sequence } }) => ({
          id: props.thread,
          attachmentId: id,
          ...(sequence !== undefined && { sequence }),
        })),
    },
  },
}).make({
  init: () => ({ all: false, enlarged: null, loads: {} }),
  update: {
    ClickedImage: ($, { occurrence }) => $.evolve({ enlarged: occurrence }),
    PinchedImage: ($, { occurrence }) =>
      $.model.loads[occurrence] === 'Loaded' ? $.evolve({ enlarged: occurrence }) : $.model,
    RequestedCloseImage: ($) => $.evolve({ enlarged: null }),
    ClickedMore: ($) => $.evolve({ all: true }),
    LoadedImage: ($, { occurrence }) =>
      $.evolve({ loads: (loads) => ({ ...loads, [occurrence]: 'Loaded' }) }),
    FailedImage: ($, { occurrence }) =>
      $.evolve({ loads: (loads) => ({ ...loads, [occurrence]: 'Failed' }) }),
  },
  view: (h, { all, enlarged, loads }) => {
    const { attachments, compact } = h.props
    const listed = listedImages(h.props, all)
    const opened = openedImage(h.props, enlarged)?.attachment
    const hidden = attachments.length - listed.length

    const image = (attachment: typeof DeliveredAttachment.Type | undefined) =>
      h.queries.images.find(
        ({ args }) =>
          args.attachmentId === attachment?.id && args.sequence === attachment?.sequence,
      )?.result

    return h.div
      .class('sent-images', compact && 'viewed-images')
      .attrs(compact ? { role: 'group', 'aria-label': 'Images from this work' } : {})
      .children(
        hidden > 0 &&
          h.button
            .key('more')
            .class('viewed-images-more')
            .attrs({ type: 'button', 'aria-label': `Show ${hidden} more images` })
            .on('click', SentImagesMessage.ClickedMore())
            .children(`+${hidden}`),
        listed.map(({ attachment, occurrence }) =>
          thumbnail(h, attachment, occurrence, image(attachment), loads[occurrence]),
        ),
        enlargedImage(h, enlarged, opened, image(opened)),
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
      'file',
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
