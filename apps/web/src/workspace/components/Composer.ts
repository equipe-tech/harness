import { threadInputLength } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { icon, providerIcon } from '#components/Icon'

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

export const composerToolbar = <M>(h: Html.H<M>, model: Model, running: boolean) =>
  h.div.class('composer-toolbar').children(
    h.button
      .class('add-attachment')
      .attrs({
        type: 'button',
        'aria-label': 'Add attachment',
        title: 'Attachments are not available in the browser',
      })
      .disabled(true)
      .children(icon(h, 'plus')),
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
      composerToolbar(h, thread, controls.running),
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
