import { ThreadId } from '@harness/contracts/ids'
import { attachmentWithholdingNotice } from '@harness/contracts/input-attachment'
import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, Schedule, Schema, Stream } from 'effect'
import { Component, Mount, Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { threadStatus } from '#components/ThreadStatus'

import { runStopText } from '../run-stop.ts'
import { WorkspaceClient, workspaceFailure } from '../services/WorkspaceClient.ts'
import { workingElapsed } from '../work-summary.ts'
import { workBlock } from './WorkBlock.ts'

const AcknowledgeThreadRead = Mount.make(
  'AcknowledgeThreadRead',
  { args: { id: ThreadId, sequence: Schema.Natural } },
  (_node, _initial, changes) =>
    WorkspaceClient.use((client) =>
      Stream.runForEach(changes, (request) =>
        client.MarkThreadRead(request).pipe(
          Effect.mapError(workspaceFailure),
          Effect.retry({
            times: 2,
            schedule: Schedule.spaced('400 millis'),
            while: ({ reason }) => reason === 'Unavailable',
          }),
          Effect.ignore,
        ),
      ),
    ).pipe(Effect.as(Component.noop)),
)

const ConversationMessage = UiSchema.TaggedEnum({ UpdatedRunTime: { now: Schema.Number } })

const runTime = Stream.fromEffect(Clock.currentTimeMillis).pipe(
  Stream.repeat(Schedule.spaced('1 second')),
)

type H = Html.H<typeof ConversationMessage.Type>

const isActive = ({ status }: ThreadDetail) => status === 'Running' || status === 'Waiting'

const entryView = (h: H, thread: ThreadDetail, entry: TimelineEntry) => {
  switch (entry._tag) {
    case 'Work':
      return workBlock(h, entry, entry.open && isActive(thread))
    case 'AttachmentsWithheld':
      return h.p
        .key(String(entry.sequence))
        .class('workspace-notice')
        .children(attachmentWithholdingNotice(entry.names))
    case 'RunStopped':
      return h.p
        .key(String(entry.sequence))
        .class('run-stop')
        .attr('data-cause', entry.cause)
        .children(runStopText(entry))
    case 'Message':
      return h.p
        .key(String(entry.sequence))
        .class(`message message-${entry.role.toLowerCase()}`)
        .attrs({ 'aria-label': entry.role })
        .children(
          entry.text,
          entry.attachments?.map(({ name }) => `\n${name}`),
        )
  }
}

const workingLine = (h: H, thread: ThreadDetail, now: number | null) => {
  const elapsed = workingElapsed(thread.runStartedAt, now)

  return h.p
    .key('working')
    .class('working-line')
    .attr('role', 'status')
    .children(
      threadStatus(h, 'Running'),
      h.span.class('working-text').children('Working'),
      elapsed !== undefined &&
        h.span.class('working-elapsed').attr('aria-hidden', 'true').children(elapsed),
    )
}

const isEmpty = ({ timeline, streaming, status }: ThreadDetail) =>
  timeline.length === 0 && !streaming && status !== 'Running'

export const Conversation = Html.component({
  name: 'Conversation',
  props: Schema.Struct({ thread: ThreadDetail, markRead: Schema.Boolean }),
  model: Schema.Struct({ now: Schema.NullOr(Schema.Number) }),
  message: ConversationMessage,
}).make({
  init: () => ({ now: null }),
  update: { UpdatedRunTime: ($, { now }) => $.evolve({ now }) },
  subscriptions: ({ props }) => [
    props.thread.status === 'Running' &&
      Subscription.make(
        'run-clock',
        Stream.map(runTime, (now) => ConversationMessage.UpdatedRunTime({ now })),
      ),
  ],
  view: (h, model) => {
    const { thread, markRead } = h.props

    const timeline = h.section
      .key(thread.id)
      .class('timeline')
      .attr('aria-label', 'Conversation timeline')
      .children(
        h.div
          .class('timeline-content')
          .children(
            isEmpty(thread)
              ? h.p.class('workspace-notice').children('No messages in this thread.')
              : thread.timeline.map((entry) => entryView(h, thread, entry)),
            thread.streaming &&
              h.p
                .key('streaming')
                .class('message message-assistant')
                .attrs({ 'aria-label': 'Assistant', 'aria-busy': 'true' })
                .children(thread.streaming),
            thread.status === 'Running' && workingLine(h, thread, model.now),
          ),
      )

    return markRead && thread.sequence > 0
      ? timeline.onMount(AcknowledgeThreadRead({ id: thread.id, sequence: thread.sequence }))
      : timeline
  },
})
