import { ThreadId } from '@harness/contracts/ids'
import { SubmittedMention } from '@harness/contracts/mention'
import {
  ChangeScheduledMessage,
  ScheduledMessage,
  ScheduledMessageChange,
  ScheduledMessageList,
} from '@harness/contracts/scheduled-message'
import { threadInputLength, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Option, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Switch } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'
import { inputClass } from '#components/Input'

import { ListScheduledMessages } from '../../queries/ListScheduledMessages.ts'
import {
  draftedSchedule,
  lastLabel,
  nextLabel,
  retypedMessage,
  ScheduleDraft,
  scheduleDraftOf,
  scheduleLabel,
  scheduleProblem,
} from '../schedule-draft.ts'
import { scheduleFailure } from '../schedule-failure.ts'
import { requireServerSupport, WorkspaceClient } from '../services/WorkspaceClient.ts'
import { scheduleFields } from './ScheduleFields.ts'

class ChangeScheduled extends Command.Service<ChangeScheduled>()('workspace/ChangeScheduled', {
  args: ChangeScheduledMessage.fields,
  success: ScheduledMessageList,
  error: WorkspaceError,
  invalidates: () => [ListScheduledMessages.entry({})],
  writes: (list) => [ListScheduledMessages.set({}, list)],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => requireServerSupport(client.ChangeScheduledMessage(request)),
    ),
  )
}

const Editing = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  mentions: Schema.Array(SubmittedMention),
  schedule: ScheduleDraft,
  rescheduled: Schema.Boolean,
})

const Message = UiSchema.TaggedEnum({
  Requested: { id: Schema.String, change: ScheduledMessageChange },
  Changed: { edited: Schema.Boolean },
  Failed: { reason: WorkspaceError.fields.reason },
  OpenedEditor: { message: ScheduledMessage },
  ClosedEditor: {},
  EditedText: { text: Schema.String },
  EditedSchedule: { schedule: ScheduleDraft },
  Saved: {},
  AskedRemoval: { id: Schema.NullOr(Schema.String) },
})

type H = Html.H<typeof Message.Type>

const iconButton = (
  h: H,
  name: 'play' | 'pen' | 'trash',
  label: string,
  disabled: boolean,
  message: typeof Message.Type,
) =>
  h.button
    .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
    .attrs({ type: 'button', ...namedHint(label) })
    .disabled(disabled)
    .on('click', message)
    .children(icon(h, name))

const textButton = (
  h: H,
  label: string,
  variant: 'primary' | 'secondary' | 'destructive',
  disabled: boolean,
  message: typeof Message.Type,
) =>
  h.button
    .class(buttonClass({ variant, size: 'xs' }))
    .attrs({ type: 'button' })
    .disabled(disabled)
    .on('click', message)
    .children(label)

const removal = (h: H, { id }: ScheduledMessage, busy: boolean) =>
  h.div
    .class('settings-row-control')
    .children(
      textButton(h, 'Cancel', 'secondary', busy, Message.AskedRemoval({ id: null })),
      textButton(
        h,
        'Delete',
        'destructive',
        busy,
        Message.Requested({ id, change: ScheduledMessageChange.cases.Remove.make({}) }),
      ),
    )

const controls = (h: H, message: ScheduledMessage, busy: boolean) => {
  const { id, enabled, waiting } = message

  return h.div.class('settings-row-control').children(
    Switch(h, {
      props: { checked: enabled, disabled: busy },
      onToggle: ({ checked }) =>
        Message.Requested({
          id,
          change: ScheduledMessageChange.cases.SetEnabled.make({ enabled: checked }),
        }),
      view: (parts) =>
        parts
          .root(h.button.class('switch').attrs({ type: 'button', 'aria-label': 'Active' }))
          .children(parts.thumb(h.span.class('switch-thumb'))),
    }),
    iconButton(
      h,
      'play',
      'Send now',
      busy || waiting !== null,
      Message.Requested({ id, change: ScheduledMessageChange.cases.SendNow.make({}) }),
    ),
    iconButton(h, 'pen', 'Edit', busy, Message.OpenedEditor({ message })),
    iconButton(h, 'trash', 'Delete', busy, Message.AskedRemoval({ id })),
  )
}

const editor = (h: H, editing: typeof Editing.Type, zone: string, busy: boolean) =>
  h.div
    .key(`edit-${editing.id}`)
    .class('settings-row scheduled-editor')
    .children(
      h.textarea
        .class(inputClass({}))
        .attrs({ 'aria-label': 'Message', maxlength: String(threadInputLength), rows: '3' })
        .value(editing.text)
        .on('input', ({ value }) => Message.EditedText({ text: value })),
      scheduleFields(h, editing.schedule, zone, (schedule) => Message.EditedSchedule({ schedule })),
      h.div
        .class('settings-row-control')
        .children(
          textButton(h, 'Cancel', 'secondary', busy, Message.ClosedEditor()),
          textButton(h, 'Save', 'primary', busy || editing.text.trim() === '', Message.Saved()),
        ),
    )

const row = (
  h: H,
  message: ScheduledMessage,
  zone: string,
  title: string | undefined,
  actions: ReturnType<typeof controls>,
) => {
  const last = lastLabel(message)

  return h.div
    .key(message.id)
    .class('settings-row scheduled-row')
    .children(
      h.div
        .class('settings-row-text')
        .children(
          h.span.class('settings-row-title scheduled-text').children(message.text),
          h.span
            .class('settings-row-detail')
            .children(`${scheduleLabel(message.schedule, zone)} · ${nextLabel(message)}`),
          title !== undefined && h.span.class('settings-row-detail truncate').children(title),
          last &&
            h.span
              .class(last.failed ? 'settings-row-error' : 'settings-row-detail')
              .children(last.text),
        ),
      actions,
    )
}

const loadFailure = (reason: WorkspaceError['reason']) =>
  reason === 'ServerOutdated'
    ? scheduleFailure(reason)
    : 'Could not load scheduled messages. Refresh to try again.'

const edited = (editing: typeof Editing.Type, now: number) => {
  const content = { text: editing.text, mentions: editing.mentions }

  if (!editing.rescheduled) {
    return ScheduledMessageChange.cases.Edit.make({ content })
  }

  const schedule = draftedSchedule(editing.schedule, now)

  return schedule && ScheduledMessageChange.cases.Edit.make({ content, schedule })
}

const ScheduledListDef = Html.component({
  name: 'ScheduledList',
  props: Schema.Struct({
    live: Schema.Boolean,
    now: Schema.Number,
    thread: Schema.NullOr(ThreadId),
    titles: Schema.Record(Schema.String, Schema.String),
  }),
  model: Schema.Struct({
    busy: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
    removing: Schema.NullOr(Schema.String),
    editing: Schema.NullOr(Editing),
  }),
  message: Message,
  queries: { scheduled: { query: ListScheduledMessages, args: () => ({}) } },
})

const requested = ScheduledListDef.update('Requested', ($, { id, change }) =>
  $.model.busy
    ? $.model
    : $.evolve({ busy: true, error: null }).run(
        ChangeScheduled.make({ id, change }).pipe(
          Command.match({
            onSuccess: () => Message.Changed({ edited: change._tag === 'Edit' }),
            onFailure: ({ reason }) => Message.Failed({ reason }),
          }),
        ),
      ),
)

const ScheduledListNoDeps = ScheduledListDef.make({
  init: () => ({ busy: false, error: null, removing: null, editing: null }),
  update: {
    Requested: requested,
    Changed: ($, { edited: saved }) =>
      $.evolve({
        busy: false,
        removing: null,
        editing: (editing) => (saved ? null : editing),
      }),
    Failed: ($, { reason }) => $.evolve({ busy: false, error: scheduleFailure(reason) }),
    OpenedEditor: ($, { message: { id, text, mentions, schedule } }) =>
      $.evolve({
        error: null,
        removing: null,
        editing: () => ({
          id,
          text,
          mentions,
          schedule: scheduleDraftOf(schedule, $.props.now),
          rescheduled: false,
        }),
      }),
    ClosedEditor: ($) => $.evolve({ editing: () => null, error: null }),
    EditedText: ($, { text }) =>
      $.evolve({
        editing: (editing) => editing && { ...editing, ...retypedMessage(editing, text) },
      }),
    EditedSchedule: ($, { schedule }) =>
      $.evolve({ editing: (editing) => editing && { ...editing, schedule, rescheduled: true } }),
    Saved: ($) => {
      const { editing } = $.model
      const change = editing && edited(editing, $.props.now)

      if (editing && !change) {
        return $.evolve({ error: scheduleProblem(editing.schedule.mode) })
      }

      return editing && change
        ? requested($, Message.Requested({ id: editing.id, change }))
        : $.model
    },
    AskedRemoval: ($, { id }) => $.evolve({ removing: id, error: null }),
  },
  view: (h, { busy, error, removing, editing }) => {
    const { scheduled } = h.queries
    const { live, thread, titles } = h.props
    const list = Option.getOrUndefined(AsyncResult.value(scheduled))

    if (list === undefined) {
      const reason = Option.getOrUndefined(AsyncResult.error(scheduled))?.reason

      return h.p
        .class(reason ? 'settings-row settings-row-error' : 'settings-row settings-row-empty')
        .attr('role', reason ? 'alert' : 'status')
        .children(reason ? loadFailure(reason) : 'Loading scheduled messages…')
    }

    const messages = list.messages.filter((message) => thread === null || message.thread === thread)
    const locked = busy || !live

    return h.div
      .class('scheduled-list')
      .children(
        error !== null && h.p.class('settings-row-error').attr('role', 'alert').children(error),
        h.div
          .class('settings-rows')
          .children(
            messages.length === 0 &&
              h.p.class('settings-row settings-row-empty').children('No scheduled messages.'),
            ...messages.map((message) =>
              editing?.id === message.id
                ? editor(h, editing, list.zone, locked)
                : row(
                    h,
                    message,
                    list.zone,
                    thread === null ? titles[message.thread] : undefined,
                    removing === message.id
                      ? removal(h, message, locked)
                      : controls(h, message, locked),
                  ),
            ),
          ),
      )
  },
})

export const ScheduledList = ScheduledListNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(ListScheduledMessages.layer, ChangeScheduled.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)
