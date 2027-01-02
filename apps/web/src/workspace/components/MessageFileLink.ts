import { ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Option, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component, Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Dialog } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { GetMessageFile } from '../../queries/GetMessageFile.ts'
import type { MessageFilePreview } from '../message-file-preview.ts'
import { draggedReference } from '../reference-drag.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { CopyText } from '../thread-organization.ts'
import { PinchOpen } from '../zoom-gesture.ts'
import { GrowFrom } from './GrowFrom.ts'
import { imageMosaic } from './ImageMosaic.ts'
import { MessageFileActions, RevealMessageFile } from './MessageFileActions.ts'
import { MessageFileContent } from './MessageFileContent.ts'

const MessageFileLinkProps = Schema.Struct({
  thread: ThreadId,
  path: Schema.String,
  line: Schema.optional(Schema.Number),
  column: Schema.optional(Schema.Number),
  image: Schema.optional(Schema.Boolean),
  deferred: Schema.optional(Schema.Boolean),
  alt: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
})

type Props = typeof MessageFileLinkProps.Type

const MessageFileDialogMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  ClickedRetry: {},
  RevealedImage: {},
  Settled: {},
})

const MessageFileDialogEvents = UiSchema.TaggedEnum({ Closed: {} })

type H = Html.H<typeof MessageFileDialogMessage.Type>

type FileResult = AsyncResult.AsyncResult<MessageFilePreview, WorkspaceError>

const fileLocation = ({ path, line, column }: Props) =>
  line === undefined ? path : `${path}:${line}${column === undefined ? '' : `:${column}`}`

const failureText = (result: FileResult) => {
  switch (Option.getOrUndefined(AsyncResult.error(result))?.reason) {
    case 'NotFound':
      return 'File not found or unavailable to this thread.'
    case 'ReadOnly':
      return 'File previews are unavailable in the read-only workspace.'
    case 'Unauthorized':
      return 'You do not have permission to read this file.'
    case 'AttachmentTooLarge':
      return 'This file is too large to preview or download.'
    case 'InvalidInput':
      return 'This file cannot be opened.'
    default:
      return 'Could not load this file.'
  }
}

const loaded = (result: FileResult) =>
  AsyncResult.isSuccess(result) && !result.waiting ? result.value : undefined

const isVideo = (path: string) => /\.(?:mp4|webm|mov|m4v|ogv)$/iu.test(path)

const inlineMedia = (h: H, props: Props, preview: MessageFilePreview | undefined) =>
  h.span
    .key('inline-image')
    .class('message-file-inline-image')
    .attrs({
      'data-thread-find-skip': '',
      'data-image-wait': '',
      'aria-busy': preview === undefined ? 'true' : undefined,
    })
    .onMount(PinchOpen().pipe(Mount.map(() => MessageFileDialogMessage.RequestedOpen())))
    .children(
      preview === undefined
        ? h.span
            .class('message-file-inline-status')
            .attr('role', 'status')
            .children(isVideo(props.path) ? 'Loading video…' : 'Loading image…')
        : MessageFileContent(h, {
            key: 'inline',
            props: { preview, inline: true, alt: props.alt },
          }),
      preview?._tag === 'Video'
        ? h.span.class('message-file-play').children(icon(h, 'play'))
        : imageMosaic(h),
    )

const inlineImage = (h: H, props: Props, result: FileResult) => {
  const preview = loaded(result)
  const shown = preview?._tag === 'Image' || preview?._tag === 'Video'

  if (shown || result.waiting || AsyncResult.isInitial(result)) {
    return inlineMedia(h, props, preview)
  }

  const reason = AsyncResult.isFailure(result)
    ? failureText(result)
    : 'This file cannot be shown as an image.'

  return h.span
    .class('message-file-inline-status')
    .attrs({ role: 'status', 'data-thread-find-skip': '' })
    .children(reason, h.span.class('message-file-inline-path').children(props.path))
}

const dialogContent = (h: H, props: Props, result: FileResult, attempt: number) => {
  const preview = loaded(result)

  if (preview !== undefined) {
    return MessageFileContent(h, {
      key: `preview-${attempt}`,
      props: { preview, line: props.line, column: props.column, alt: props.alt },
    })
  }

  const status = h.span.class('message-file-status')

  return AsyncResult.isFailure(result) && !result.waiting
    ? status.attr('role', 'alert').children(
        failureText(result),
        h.button
          .class(buttonClass({ variant: 'secondary' }))
          .attr('type', 'button')
          .on('click', MessageFileDialogMessage.ClickedRetry())
          .children('Try again'),
      )
    : status.attr('role', 'status').children('Loading file…')
}

const closeButton = buttonClass({ variant: 'ghost', iconOnly: true })

const MessageFileDialog = Html.component({
  name: 'MessageFileDialog',
  props: Schema.Struct({
    ...MessageFileLinkProps.fields,
    opened: Schema.optionalKey(Schema.Literal(true)),
  }),
  slots: ['label'],
  model: Schema.Struct({
    open: Schema.Boolean,
    attempt: Schema.Natural,
    revealed: Schema.Boolean,
  }),
  message: MessageFileDialogMessage,
  events: MessageFileDialogEvents,
  restore: false,
  queries: {
    thumbnail: {
      query: GetMessageFile,
      dropPrevious: true,
      args: ({ props, model }) =>
        props.image && model.revealed
          ? { id: props.thread, path: props.path, attempt: 0 }
          : undefined,
    },
    file: {
      query: GetMessageFile,
      dropPrevious: true,
      args: ({ props, model }) =>
        model.open ? { id: props.thread, path: props.path, attempt: model.attempt } : undefined,
    },
  },
}).make({
  init: ({ props: { opened, deferred } }) => ({
    open: opened === true,
    attempt: opened ? 1 : 0,
    revealed: deferred !== true,
  }),
  onPropsChange: ({ deferred }) =>
    deferred ? undefined : MessageFileDialogMessage.RevealedImage(),
  update: {
    RequestedOpen: ($) => $.evolve({ open: true, attempt: $.model.attempt + 1 }),
    RequestedClose: ($) => $.evolve({ open: false }),
    ClickedRetry: ($) => $.evolve({ attempt: $.model.attempt + 1 }),
    RevealedImage: ($) => ($.model.revealed ? $.model : $.evolve({ revealed: true })),
    Settled: ($) => ($.model.open ? $.model : $.emit(MessageFileDialogEvents.Closed())),
  },
  view: (h, { open, attempt }) => {
    const {
      props,
      queries: { thumbnail, file },
    } = h

    const location = fileLocation(props)
    const title = props.title ? `${props.title}\n${location}` : location

    return Dialog(h, {
      key: 'dialog',
      props: { open },
      onEmit: {
        RequestedOpen: () => MessageFileDialogMessage.RequestedOpen(),
        RequestedClose: () => MessageFileDialogMessage.RequestedClose(),
        Settled: () => MessageFileDialogMessage.Settled(),
      },
      view: (dialog) =>
        h.span.class('dialog-host').children(
          !props.opened &&
            dialog
              .trigger(
                h.button
                  .id(h.id('origin'))
                  .class('message-link message-file-link')
                  .attrs({ title, ...draggedReference({ _tag: 'File', path: props.path }) }),
              )
              .children(
                props.image && inlineImage(h, props, thumbnail),
                icon(h, 'file'),
                h.slots.label,
              ),
          dialog.portal(h.div)?.children(
            dialog.backdrop(h.div.class('dialog-backdrop')),
            dialog.viewport(h.div.class('dialog-viewport message-file-viewport')).children(
              dialog
                .popup(h.div.class('dialog message-file-dialog'))
                .onMount(GrowFrom({ origin: h.id('origin') }))
                .children(
                  h.div.class('message-file-header').children(
                    icon(h, 'file'),
                    dialog
                      .title(h.h2.class('message-file-title truncate'))
                      .attr('title', location)
                      .children(location),
                    dialog
                      .initialFocus(dialog.close(h.button.class(closeButton)))
                      .attr('aria-label', 'Close preview')
                      .children(icon(h, 'close')),
                  ),
                  open &&
                    h.div
                      .class('message-file-preview')
                      .children(dialogContent(h, props, file, attempt)),
                  open &&
                    MessageFileActions(h, {
                      key: 'actions',
                      props: {
                        thread: props.thread,
                        path: props.path,
                        file: loaded(file)?.file ?? null,
                        canReveal: loaded(file)?.canReveal !== false,
                      },
                    }),
                ),
            ),
          ),
        ),
    })
  },
})

export const MessageFileLinkNoDeps = Html.component({
  name: 'MessageFileLink',
  props: MessageFileLinkProps,
  slots: ['label'],
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: {},
  view: (h) => {
    const { thread, path, line, column, image } = h.props

    return MessageFileDialog(h, {
      key: JSON.stringify([thread, path, line, column, image]),
      props: h.props,
      slots: { label: h.slots.label },
    })
  },
})

const fileLayer = Layer.mergeAll(GetMessageFile.layer, RevealMessageFile.layer, CopyText.layer)

export const MessageFileLink = MessageFileLinkNoDeps.pipe(
  Component.provide(fileLayer.pipe(Layer.provide(WorkspaceClient.layer))),
)

export const MessageFileViewer = MessageFileDialog.pipe(Component.provide(fileLayer))
