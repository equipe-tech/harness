import { ThreadId } from '@harness/contracts/ids'
import { AttachmentId, FileAttachment } from '@harness/contracts/input-attachment'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { dialogFrame } from '#components/DialogFrame'
import { icon } from '#components/Icon'

import { GetThreadFile } from '../../queries/GetThreadFile.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { attachedFile } from './AttachedFile.ts'
import { GrowFrom } from './GrowFrom.ts'
import { DownloadFile } from './MessageFileActions.ts'
import { MessageFileContent } from './MessageFileContent.ts'

const SentFilesMessage = UiSchema.TaggedEnum({
  ClickedFile: { id: AttachmentId },
  ClickedRetry: {},
  ClickedDownload: {},
  SettledDownload: {},
  RequestedClose: {},
})

type H = Html.H<typeof SentFilesMessage.Type>

type Opened = AsyncResult.AsyncResult<typeof GetThreadFile.success.Type, unknown>

const fileContent = (h: H, opened: Opened, attempt: number) => {
  if (AsyncResult.isSuccess(opened)) {
    return MessageFileContent(h, { key: `preview-${attempt}`, props: { preview: opened.value } })
  }

  const status = h.span.class('message-file-status')

  return AsyncResult.isFailure(opened) && !opened.waiting
    ? status.attr('role', 'alert').children(
        'Could not load this file.',
        h.button
          .class(buttonClass({ variant: 'secondary' }))
          .attr('type', 'button')
          .on('click', SentFilesMessage.ClickedRetry())
          .children('Try again'),
      )
    : status.attr('role', 'status').children('Loading file…')
}

const fileDialog = (h: H, file: FileAttachment | undefined, opened: Opened, attempt: number) =>
  dialogFrame(h, {
    key: 'sent-file',
    open: file !== undefined,
    closed: SentFilesMessage.RequestedClose(),
    viewportClass: 'message-file-viewport',
    popup: (dialog) =>
      file !== undefined &&
      dialog
        .popup(h.div.class('dialog message-file-dialog'))
        .onMount(GrowFrom({ origin: h.id(file.id) }))
        .children(
          h.div.class('message-file-header').children(
            icon(h, 'file'),
            dialog
              .title(h.h2.class('message-file-title truncate'))
              .attrs({ title: file.name, dir: 'auto' })
              .children(file.name),
            dialog
              .initialFocus(
                dialog.close(h.button.class(buttonClass({ variant: 'ghost', iconOnly: true }))),
              )
              .attr('aria-label', 'Close preview')
              .children(icon(h, 'close')),
          ),
          h.div.class('message-file-preview').children(fileContent(h, opened, attempt)),
          h.div.class('message-file-actions').children(
            h.button
              .class(buttonClass({ variant: 'ghost' }))
              .attr('type', 'button')
              .disabled(!AsyncResult.isSuccess(opened))
              .on('click', SentFilesMessage.ClickedDownload())
              .children(icon(h, 'importFile'), 'Download'),
          ),
        ),
  })

export const SentFilesNoDeps = Html.component({
  name: 'SentFiles',
  props: Schema.Struct({ thread: ThreadId, files: Schema.Array(FileAttachment) }),
  model: Schema.Struct({ opened: Schema.NullOr(AttachmentId), attempt: Schema.Natural }),
  message: SentFilesMessage,
  queries: {
    file: {
      query: GetThreadFile,
      dropPrevious: true,
      args: ({ props, model }) =>
        model.opened === null
          ? undefined
          : { id: props.thread, attachmentId: model.opened, attempt: model.attempt },
    },
  },
}).make({
  init: () => ({ opened: null, attempt: 0 }),
  update: {
    ClickedFile: ($, { id }) => $.evolve({ opened: id }),
    ClickedRetry: ($) => $.evolve({ attempt: (attempt) => attempt + 1 }),
    ClickedDownload: ($) => {
      const { file } = $.queries

      return AsyncResult.isSuccess(file)
        ? $.run(
            DownloadFile.make({ file: file.value.file }).pipe(
              Command.map(() => SentFilesMessage.SettledDownload()),
            ),
          )
        : $.model
    },
    SettledDownload: ($) => $.model,
    RequestedClose: ($) => $.evolve({ opened: null }),
  },
  view: (h, { opened, attempt }) => {
    const { files } = h.props

    return h.div.class('sent-files').children(
      files.map((file) =>
        h.button
          .key(file.id)
          .id(h.id(file.id))
          .class('sent-file')
          .attrs({ type: 'button', 'aria-label': `Open ${file.name}` })
          .on('click', SentFilesMessage.ClickedFile({ id: file.id }))
          .children(attachedFile(h, file)),
      ),
      fileDialog(
        h,
        files.find(({ id }) => id === opened),
        h.queries.file,
        attempt,
      ),
    )
  },
})

export const SentFiles = SentFilesNoDeps.pipe(
  Component.provide(GetThreadFile.layer.pipe(Layer.provide(WorkspaceClient.layer))),
)
