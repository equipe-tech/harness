import { threadInputLength } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { icon, providerIcon } from '#components/Icon'

const meter = <M>(h: Html.H<M>, label: string, value: number) =>
  h.span
    .class('metric')
    .children(
      h.span(label),
      h.meter.attrs({ min: '0', max: '100', value: String(value), 'aria-label': label }),
      h.span.class('metric-value').children(`${value}%`),
    )

type Controls<M> = {
  readonly text: string
  readonly locked: boolean
  readonly sending: boolean
  readonly running: boolean
  readonly notice: string | undefined
  readonly edit: (text: string) => M
  readonly submit: () => M
}

const messageField = <M>(h: Html.H<M>, thread: ThreadDetail, controls: Controls<M> | undefined) =>
  h.textarea
    .attrs({
      rows: '2',
      readonly: controls && !controls.sending ? undefined : '',
      'aria-label': 'Message draft',
      placeholder: controls ? 'Continue this thread' : undefined,
      maxlength: String(threadInputLength),
    })
    .value(controls?.text ?? thread.draft ?? '')
    .on('input', ({ value }) => controls?.edit(value))

const toolbar = <M>(h: Html.H<M>, thread: ThreadDetail, running: boolean) =>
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
        providerIcon(h, thread.provider),
        h.span(thread.model),
        h.span.class('muted').children(`· ${thread.thinking}`),
      ),
    running && h.span.class('composer-status').attr('role', 'status').children('Running'),
    thread.meters &&
      h.div
        .class('metrics')
        .children(
          meter(h, 'Context', thread.meters.context),
          meter(h, 'Cache', thread.meters.cache),
          meter(h, 'Quota', thread.meters.quota),
        ),
  )

const threadContext = <M>(h: Html.H<M>, thread: ThreadDetail, controls: Controls<M> | undefined) =>
  h.div.class('composer-context').children(
    h.div
      .class('context-item')
      .attrs({ title: thread.project })
      .children(icon(h, 'folder'), h.span.class('truncate').children(thread.projectName)),
    thread.branch &&
      h.div
        .class('context-item branch-context')
        .children(
          icon(h, 'branch'),
          h.span.class('truncate').children(thread.branch),
          icon(h, 'lock'),
        ),
    h.div
      .class('context-item host-context')
      .children(
        icon(h, 'screen'),
        thread.host && h.span(thread.host),
        h.span.class('muted').children('local'),
      ),
    h.button
      .class('send')
      .attrs({
        type: 'submit',
        'aria-label': controls?.sending ? 'Sending message' : 'Send message',
        'aria-busy': `${controls?.sending ?? false}`,
      })
      .disabled(!controls || controls.locked || controls.text.trim().length === 0)
      .children(icon(h, 'send')),
  )

export const composer = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  controls: Controls<M> | undefined,
) =>
  h.section
    .class('composer-area')
    .attr('aria-label', 'Thread context')
    .children(
      controls?.notice &&
        h.p.class('composer-notice').attr('role', 'alert').children(controls.notice),
      h.form
        .class('composer')
        .attr('data-mode', controls ? 'live' : 'preview')
        .on('submit', () => controls?.submit())
        .children(
          h.div
            .class('composer-raised')
            .children(
              messageField(h, thread, controls),
              toolbar(h, thread, controls?.running ?? false),
            ),
          threadContext(h, thread, controls),
        ),
    )
