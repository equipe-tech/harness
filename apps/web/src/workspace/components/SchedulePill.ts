import { ThreadId } from '@harness/contracts/ids'
import { Layer, Option, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { dialogFrame } from '#components/DialogFrame'
import { icon } from '#components/Icon'

import { ListScheduledMessages } from '../../queries/ListScheduledMessages.ts'
import { counted } from '../count-label.ts'
import { nextLabel, nextMessage } from '../schedule-draft.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { ScheduledList } from './ScheduledList.ts'

const Message = UiSchema.TaggedEnum({ Changed: { open: Schema.Boolean } })

const SchedulePillNoDeps = Html.component({
  name: 'SchedulePill',
  props: Schema.Struct({ thread: ThreadId, live: Schema.Boolean, now: Schema.Number }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: Message,
  queries: { scheduled: { query: ListScheduledMessages, args: () => ({}) } },
}).make({
  init: () => ({ open: false }),
  update: { Changed: ($, { open }) => $.evolve({ open }) },
  view: (h, { open }) => {
    const { thread, live, now } = h.props
    const list = Option.getOrUndefined(AsyncResult.value(h.queries.scheduled))
    const messages = list?.messages.filter((message) => message.thread === thread) ?? []

    if (messages.length === 0 && !open) {
      return h.div.attr('hidden', '')
    }

    const next = nextMessage(messages)

    return h.div.class('schedule-pill').children(
      h.button
        .class('worker-badge')
        .attrs({ type: 'button', 'aria-haspopup': 'dialog' })
        .on('click', Message.Changed({ open: true }))
        .children(
          icon(h, 'history'),
          h.span.children(next ? nextLabel(next) : `${counted(messages.length, 'message')} paused`),
        ),
      dialogFrame(h, {
        key: 'scheduled-messages',
        open,
        closed: Message.Changed({ open: false }),
        popup: (dialog) =>
          dialog.popup(h.div.class('dialog schedule-dialog')).children(
            h.div
              .class('dialog-header')
              .children(dialog.title(h.h2.class('dialog-title')).children('Scheduled messages')),
            h.div
              .class('dialog-body')
              .children(open && ScheduledList(h, { props: { live, now, thread, titles: {} } })),
            h.div.class('dialog-footer').children(
              h.div.class('dialog-actions').children(
                h.button
                  .class(buttonClass({ variant: 'secondary' }))
                  .attr('type', 'button')
                  .on('click', Message.Changed({ open: false }))
                  .children('Close'),
              ),
            ),
          ),
      }),
    )
  },
})

export const SchedulePill = SchedulePillNoDeps.pipe(
  Component.provide(ListScheduledMessages.layer.pipe(Layer.provide(WorkspaceClient.layer))),
)
