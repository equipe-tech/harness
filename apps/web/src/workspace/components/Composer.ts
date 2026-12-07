import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import {
  AttachmentName,
  attachmentCountLimit,
  attachmentSizeLimit,
  ImageMediaType,
  InputAttachment,
} from '@harness/contracts/input-attachment'
import type { AttachmentId } from '@harness/contracts/input-attachment'
import {
  SubmitThreadInput,
  threadInputLength,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'
import type { View } from 'effect/ui'
import { HtmlFiles } from 'effect/ui/html'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon, providerIcon } from '#components/Icon'

import { SelectedFiles } from '../attachment-draft.ts'
import { WorkspaceClient, workspaceFailure } from '../services/WorkspaceClient.ts'

export class SendThreadInput extends Command.Service<SendThreadInput>()(
  'workspace/SendThreadInput',
  {
    args: SubmitThreadInput.fields,
    success: InputId,
    error: WorkspaceError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.SubmitThreadInput(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export class CancelThreadRun extends Command.Service<CancelThreadRun>()(
  'workspace/CancelThreadRun',
  { args: { id: ThreadId, runId: RunId }, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.CancelThreadRun(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export class UploadAttachments extends Command.Service<UploadAttachments>()(
  'workspace/UploadAttachments',
  {
    args: { files: SelectedFiles },
    success: Schema.Array(InputAttachment),
    error: WorkspaceError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return Effect.fnUntraced(function* ({ files }) {
        if (files.length > attachmentCountLimit) {
          return yield* new WorkspaceError({ reason: 'TooManyAttachments' })
        }

        return yield* Effect.forEach(files, (file) =>
          Effect.gen(function* () {
            if (file.size > attachmentSizeLimit) {
              return yield* new WorkspaceError({ reason: 'AttachmentTooLarge' })
            }

            const name = yield* Schema.decodeUnknownEffect(AttachmentName)(file.name).pipe(
              Effect.mapError(() => new WorkspaceError({ reason: 'InvalidInput' })),
            )

            const bytes = yield* HtmlFiles.readAsBytes(file).pipe(Effect.mapError(workspaceFailure))

            return yield* client
              .UploadAttachment({ name, mediaType: file.type, bytes })
              .pipe(Effect.mapError(workspaceFailure))
          }),
        )
      })
    }),
  )
}

type IconName = Parameters<typeof icon>[1]

export const contextLabel = <M>(h: Html.H<M>, name: IconName, label: string, detail?: string) => [
  icon(h, name),
  h.span.class('truncate').children(label),
  detail && h.span.class('muted context-detail').children(`· ${detail}`),
]

type Field<M> = {
  readonly rows: 1 | 2
  readonly text: string
  readonly placeholder: string
  readonly readOnly: boolean
  readonly edit: ((text: string) => M) | undefined
  readonly submit: (() => M) | undefined
}

export const messageField = <M>(h: Html.H<M>, field: Field<M>) =>
  h.textarea
    .attrs({
      rows: String(field.rows),
      readonly: field.readOnly ? '' : undefined,
      'aria-label': 'Message draft',
      placeholder: field.placeholder || undefined,
      maxlength: String(threadInputLength),
    })
    .value(field.text)
    .on('input', ({ value }) => field.edit?.(value))
    .on(
      'keydown',
      ({ key, shift, composing }) =>
        key === 'Enter' && !shift && !composing ? field.submit?.() : undefined,
      { preventDefault: true },
    )

type Model = Pick<ThreadDetail, 'provider' | 'model' | 'thinking' | 'speed'> & {
  readonly name?: string
}

const speedNames = new Map([
  ['fast', 'Fast mode'],
  ['ultrafast', 'Ultrafast'],
])

export const modelSummary = <M>(h: Html.H<M>, model: Model) => [
  providerIcon(h, model.provider),
  h.span.class('truncate').children(model.name ?? model.model),
  h.span.class('muted').children(`· ${model.thinking}`),
  model.speed !== 'standard' &&
    h.span
      .class('model-speed')
      .children(
        icon(h, 'bolt'),
        h.span.class('visually-hidden').children(speedNames.get(model.speed) ?? model.speed),
      ),
]

export const modelLabel = <M>(h: Html.H<M>, model: Model) =>
  h.div.class('model-label').children(...modelSummary(h, model))

type AttachmentControls<M> = {
  readonly attachments: ReadonlyArray<InputAttachment>
  readonly uploading: boolean
  readonly locked: boolean
  readonly canAttach: boolean
  readonly pick: (files: ReadonlyArray<File>) => M
  readonly remove: (id: AttachmentId) => M
}

const attachmentPicker = <M>(h: Html.H<M>, controls?: AttachmentControls<M>) =>
  h.label
    .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }), 'add-attachment')
    .children(
      icon(h, 'plus'),
      h.input
        .key(String(controls?.uploading ?? false))
        .class('attachment-input')
        .attrs({
          type: 'file',
          multiple: '',
          accept: ImageMediaType.literals.join(','),
          'aria-label': 'Add attachment',
        })
        .disabled(
          controls === undefined ||
            controls.locked ||
            !controls.canAttach ||
            controls.attachments.length >= attachmentCountLimit,
        )
        .on('change', ({ files }) => (files.length === 0 ? undefined : controls?.pick(files))),
    )

export const attachmentList = <M>(h: Html.H<M>, controls: AttachmentControls<M>) =>
  controls.attachments.length > 0 &&
  h.ul
    .class('attachment-list')
    .attr('aria-label', 'Attachments')
    .children(
      controls.attachments.map(({ id, name }) =>
        h.li.key(id).children(
          name,
          h.button
            .attrs({ type: 'button', 'aria-label': `Remove ${name}` })
            .disabled(controls.locked)
            .on('click', () => controls.remove(id))
            .children('×'),
        ),
      ),
    )

export const composerToolbar = <M>(
  h: Html.H<M>,
  model: View.Content<M, never>,
  attachments: AttachmentControls<M> | undefined,
  actions: View.Children<M, never>,
) =>
  h.div
    .class('composer-toolbar')
    .children(
      attachmentPicker(h, attachments),
      model,
      h.div.class('composer-actions').children(...actions),
    )

type Send = {
  readonly sending: boolean
  readonly disabled: boolean
}

export const sendButton = <M>(h: Html.H<M>, send: Send) =>
  h.button
    .class(buttonClass({ iconOnly: true }), 'send')
    .attrs({
      type: 'submit',
      'aria-label': send.sending ? 'Sending message' : 'Send message',
      'aria-busy': `${send.sending}`,
    })
    .disabled(send.disabled)
    .children(icon(h, 'send'))

type Stop<M> = {
  readonly stopping: boolean
  readonly primary: boolean
  readonly stop: (() => M) | undefined
}

export const stopButton = <M>(h: Html.H<M>, stop: Stop<M>) =>
  h.button
    .class(
      buttonClass({ variant: stop.primary ? 'primary' : 'secondary', iconOnly: true }),
      'send stop',
    )
    .attrs({
      type: 'button',
      'aria-label': stop.stopping ? 'Stopping run' : 'Stop run',
      'aria-busy': `${stop.stopping}`,
    })
    .disabled(stop.stopping || stop.stop === undefined)
    .on('click', () => stop.stop?.())
    .children(icon(h, 'stop'))

type Frame<M> = {
  readonly label: string
  readonly live: boolean
  readonly notice: string | undefined
  readonly submit: (() => M) | undefined
  readonly raised: View.Children<M, never>
  readonly context: View.Children<M, never> | undefined
}

export const composerFrame = <M>(h: Html.H<M>, frame: Frame<M>) =>
  h.section
    .class('composer-area')
    .attr('aria-label', frame.label)
    .children(
      frame.notice && h.p.class('composer-notice').attr('role', 'alert').children(frame.notice),
      h.form
        .class('composer')
        .attr('data-mode', frame.live ? 'live' : 'preview')
        .on('submit', () => frame.submit?.())
        .children(
          h.div.class('composer-raised').children(...frame.raised),
          frame.context && h.div.class('composer-context').children(...frame.context),
        ),
    )

type Controls<M> = {
  readonly text: string
  readonly locked: boolean
  readonly sending: boolean
  readonly running: boolean
  readonly stopping: boolean
  readonly notice: string | undefined
  readonly edit: (text: string) => M
  readonly submit: () => M
  readonly stop: (() => M) | undefined
  readonly attachments: AttachmentControls<M>
}

const savedComposer = <M>(h: Html.H<M>, thread: ThreadDetail) =>
  composerFrame(h, {
    label: 'Reply',
    live: false,
    notice: undefined,
    submit: undefined,
    raised: [
      messageField(h, {
        rows: 1,
        text: thread.draft ?? '',
        placeholder: '',
        readOnly: true,
        edit: undefined,
        submit: undefined,
      }),
      composerToolbar(h, modelLabel(h, thread), undefined, [
        sendButton(h, { sending: false, disabled: true }),
      ]),
    ],
    context: undefined,
  })

const liveComposer = <M>(h: Html.H<M>, thread: ThreadDetail, controls: Controls<M>) =>
  composerFrame(h, {
    label: 'Reply',
    live: true,
    notice: controls.notice,
    submit: controls.submit,
    raised: [
      messageField(h, {
        rows: 1,
        text: controls.text,
        placeholder: 'Continue this thread',
        readOnly: controls.sending,
        edit: controls.edit,
        submit: controls.submit,
      }),
      attachmentList(h, controls.attachments),
      composerToolbar(h, modelLabel(h, thread), controls.attachments, [
        (controls.running || controls.stop !== undefined) &&
          stopButton(h, {
            stopping: controls.stopping,
            primary: controls.running,
            stop: controls.stop,
          }),
        !controls.running &&
          sendButton(h, {
            sending: controls.sending,
            disabled: controls.locked || controls.text.trim().length === 0,
          }),
      ]),
    ],
    context: undefined,
  })

export const composer = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  controls: Controls<M> | undefined,
) => (controls === undefined ? savedComposer(h, thread) : liveComposer(h, thread, controls))
