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
    args: { files: SelectedFiles, remaining: Schema.Natural },
    success: Schema.Array(InputAttachment),
    error: WorkspaceError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return Effect.fnUntraced(function* ({ files, remaining }) {
        if (files.length > remaining) {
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

const meter = <M>(h: Html.H<M>, label: string, value: number) =>
  h.span
    .class('metric')
    .children(
      h.span(label),
      h.meter.attrs({ min: '0', max: '100', value: String(value), 'aria-label': label }),
      h.span.class('metric-value').children(`${value}%`),
    )

export const contextLabel = <M>(h: Html.H<M>, name: IconName, label: string, detail?: string) => [
  icon(h, name),
  h.span.class('truncate').children(label),
  detail && h.span.class('muted context-detail').children(`· ${detail}`),
]

const contextItem = <M>(h: Html.H<M>, name: IconName, label: string, title?: string) =>
  h.div
    .class('context-item')
    .attrs({ title })
    .children(...contextLabel(h, name, label))

type Field<M> = {
  readonly text: string
  readonly placeholder: string
  readonly readOnly: boolean
  readonly edit: ((text: string) => M) | undefined
  readonly submit: (() => M) | undefined
}

export const messageField = <M>(h: Html.H<M>, field: Field<M>) =>
  h.textarea
    .attrs({
      rows: '2',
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

type Model = Pick<ThreadDetail, 'provider' | 'model' | 'thinking' | 'meters'>

type AttachmentControls<M> = {
  readonly attachments: ReadonlyArray<InputAttachment>
  readonly uploading: boolean
  readonly locked: boolean
  readonly canAttach: boolean
  readonly pick: (files: ReadonlyArray<File>) => M
  readonly remove: (id: AttachmentId) => M
}

const attachmentPicker = <M>(h: Html.H<M>, controls?: AttachmentControls<M>) =>
  h.label.class('add-attachment').children(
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
  model: Model,
  running: boolean,
  attachments?: AttachmentControls<M>,
) =>
  h.div
    .class('composer-toolbar')
    .children(
      attachmentPicker(h, attachments),
      h.div
        .class('model-label')
        .children(
          providerIcon(h, model.provider),
          h.span(model.model),
          h.span.class('muted').children(`· ${model.thinking}`),
        ),
      running && h.span.class('composer-status').attr('role', 'status').children('Running'),
      model.meters &&
        h.div
          .class('metrics')
          .children(
            model.meters.context !== undefined && meter(h, 'Context', model.meters.context),
            model.meters.quota && meter(h, 'Quota', model.meters.quota.usedPercent),
          ),
    )

type Send = {
  readonly sending: boolean
  readonly disabled: boolean
}

export const sendButton = <M>(h: Html.H<M>, send: Send) =>
  h.button
    .class('send')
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
    .class(stop.primary ? 'send stop' : 'send stop quiet')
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
  readonly context: View.Children<M, never>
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
          h.div.class('composer-context').children(...frame.context),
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

const threadContext = <M>(h: Html.H<M>, thread: ThreadDetail) => [
  contextItem(h, 'folder', thread.projectName, thread.project),
  thread.branch && contextItem(h, 'branch', thread.branch),
  h.div
    .class('context-item host-context')
    .children(icon(h, 'screen'), thread.host && h.span(thread.host)),
]

const savedComposer = <M>(h: Html.H<M>, thread: ThreadDetail) =>
  composerFrame(h, {
    label: 'Thread context',
    live: false,
    notice: undefined,
    submit: undefined,
    raised: [
      messageField(h, {
        text: thread.draft ?? '',
        placeholder: '',
        readOnly: true,
        edit: undefined,
        submit: undefined,
      }),
      composerToolbar(h, thread, false),
    ],
    context: [...threadContext(h, thread), sendButton(h, { sending: false, disabled: true })],
  })

const liveComposer = <M>(h: Html.H<M>, thread: ThreadDetail, controls: Controls<M>) =>
  composerFrame(h, {
    label: 'Thread context',
    live: true,
    notice: controls.notice,
    submit: controls.submit,
    raised: [
      messageField(h, {
        text: controls.text,
        placeholder: 'Continue this thread',
        readOnly: controls.sending,
        edit: controls.edit,
        submit: controls.submit,
      }),
      attachmentList(h, controls.attachments),
      composerToolbar(h, thread, controls.running, controls.attachments),
    ],
    context: [
      ...threadContext(h, thread),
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
    ],
  })

export const composer = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  controls: Controls<M> | undefined,
) => (controls === undefined ? savedComposer(h, thread) : liveComposer(h, thread, controls))
