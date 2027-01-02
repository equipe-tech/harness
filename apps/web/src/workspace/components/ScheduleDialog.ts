import { ThreadId } from '@harness/contracts/ids'
import { SubmittedMention } from '@harness/contracts/mention'
import { ScheduledMessageList, ScheduleMessage } from '@harness/contracts/scheduled-message'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Option, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { namedHint } from '#components/ControlHint'
import { dialogFrame } from '#components/DialogFrame'
import { icon } from '#components/Icon'

import { ListScheduledMessages } from '../../queries/ListScheduledMessages.ts'
import {
  draftedSchedule,
  newScheduleDraft,
  ScheduleDraft,
  scheduleProblem,
} from '../schedule-draft.ts'
import { scheduleFailure } from '../schedule-failure.ts'
import { requireServerSupport, WorkspaceClient } from '../services/WorkspaceClient.ts'
import { scheduleFields } from './ScheduleFields.ts'

class SendLater extends Command.Service<SendLater>()('workspace/SendLater', {
  args: ScheduleMessage.fields,
  success: ScheduledMessageList,
  error: WorkspaceError,
  invalidates: () => [ListScheduledMessages.entry({})],
  writes: (list) => [ListScheduledMessages.set({}, list)],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => requireServerSupport(client.ScheduleMessage(request)),
    ),
  )
}

const Message = UiSchema.TaggedEnum({
  Opened: { id: Schema.String },
  Closed: {},
  Edited: { schedule: ScheduleDraft },
  Confirmed: {},
  Saved: { text: Schema.String },
  Failed: { reason: WorkspaceError.fields.reason },
})

type H = Html.H<typeof Message.Type>

const opened = () => Message.Opened({ id: crypto.randomUUID() })

const dialogButton = (
  h: H,
  label: string,
  variant: 'primary' | 'secondary',
  disabled: boolean,
  message: typeof Message.Type,
) =>
  h.button
    .class(buttonClass({ variant }))
    .attr('type', 'button')
    .disabled(disabled)
    .on('click', message)
    .children(label)

const ScheduleButtonNoDeps = Html.component({
  name: 'ScheduleButton',
  props: Schema.Struct({
    thread: ThreadId,
    text: Schema.String,
    mentions: Schema.Array(SubmittedMention),
    images: Schema.Boolean,
    disabled: Schema.Boolean,
    now: Schema.Number,
  }),
  model: Schema.Struct({
    request: Schema.NullOr(Schema.String),
    schedule: ScheduleDraft,
    saving: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: Message,
  events: UiSchema.TaggedEnum({ Scheduled: { text: Schema.String } }),
  queries: { scheduled: { query: ListScheduledMessages, args: () => ({}) } },
}).make({
  init: ($) => ({
    request: null,
    schedule: newScheduleDraft($.props.now),
    saving: false,
    error: null,
  }),
  update: {
    Opened: ($, { id }) =>
      $.evolve({
        request: id,
        schedule: () => newScheduleDraft($.props.now),
        error: null,
      }),
    Closed: ($) => ($.model.saving ? $.model : $.evolve({ request: null })),
    Edited: ($, { schedule }) => $.evolve({ schedule: () => schedule, error: null }),
    Confirmed: ($) => {
      const { request, saving } = $.model
      const { thread, text, mentions, images, disabled, now } = $.props
      const schedule = draftedSchedule($.model.schedule, now)

      if (request === null || saving || images || disabled) {
        return $.model
      }

      if (schedule === undefined) {
        return $.evolve({ error: scheduleProblem($.model.schedule.mode) })
      }

      return $.evolve({ saving: true, error: null }).run(
        SendLater.make({ id: request, thread, text, mentions, schedule }).pipe(
          Command.match({
            onSuccess: () => Message.Saved({ text }),
            onFailure: ({ reason }) => Message.Failed({ reason }),
          }),
        ),
      )
    },
    Saved: ($, { text }) =>
      $.evolve({ request: null, saving: false }).emit({ _tag: 'Scheduled', text }),
    Failed: ($, { reason }) => $.evolve({ saving: false, error: scheduleFailure(reason) }),
  },
  view: (h, { request, schedule, saving, error }) => {
    const { images, disabled, text } = h.props
    const zone = Option.getOrUndefined(AsyncResult.value(h.queries.scheduled))?.zone ?? ''
    const problem = images ? 'Remove the images to schedule this message.' : error

    return h.div.children(
      h.button
        .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
        .attrs({ type: 'button', ...namedHint('Schedule message') })
        .disabled(disabled)
        .on('click', opened)
        .children(icon(h, 'history')),
      dialogFrame(h, {
        key: 'schedule-message',
        open: request !== null,
        closed: Message.Closed(),
        popup: (dialog) =>
          dialog.popup(h.div.class('dialog')).children(
            h.div
              .class('dialog-header')
              .children(dialog.title(h.h2.class('dialog-title')).children('Schedule message')),
            h.div.class('dialog-body').children(
              h.p.class('scheduled-text dialog-note').children(text),
              scheduleFields(h, schedule, zone, (next) => Message.Edited({ schedule: next })),
            ),
            h.div
              .class('dialog-footer')
              .children(
                h.p.class('dialog-status').attr('role', 'alert').children(problem),
                h.div
                  .class('dialog-actions')
                  .children(
                    dialogButton(h, 'Cancel', 'secondary', saving, Message.Closed()),
                    dialogButton(
                      h,
                      saving ? 'Scheduling…' : 'Schedule',
                      'primary',
                      saving || images || disabled,
                      Message.Confirmed(),
                    ),
                  ),
              ),
          ),
      }),
    )
  },
})

export const ScheduleButton = ScheduleButtonNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(ListScheduledMessages.layer, SendLater.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)
