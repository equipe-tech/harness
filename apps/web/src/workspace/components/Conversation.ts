import { ThreadId } from '@harness/contracts/ids'
import { attachmentWithholdingNotice } from '@harness/contracts/input-attachment'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Effect, Schedule, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { retryWait, runActivity } from '../run-activity.ts'
import { runStopText } from '../run-stop.ts'
import { WorkspaceClient, workspaceFailure } from '../services/WorkspaceClient.ts'
import { answerCard } from './AnswerCard.ts'
import { workBlock } from './WorkBlock.ts'
import { WorkingLine } from './WorkingLine.ts'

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

const isActive = ({ status }: ThreadDetail) => status === 'Running' || status === 'Waiting'

type Work = Extract<TimelineEntry, { _tag: 'Work' }>

const answeredInPlace = (step: Work['steps'][number]) =>
  step._tag === 'Tool' &&
  step.kind === 'Question' &&
  (step.status === 'Waiting' || step.status === 'Completed')

const workView = <M>(h: Html.H<M>, thread: ThreadDetail, work: Work) => {
  const worker = thread.coordinator !== undefined
  const steps = worker ? work.steps : work.steps.filter((step) => !answeredInPlace(step))

  return steps.length > 0 && workBlock(h, { ...work, steps }, isActive(thread), worker)
}

const entryView = <M>(h: Html.H<M>, thread: ThreadDetail, entry: TimelineEntry) => {
  switch (entry._tag) {
    case 'Work':
      return workView(h, thread, entry)
    case 'Answer':
      return answerCard(h, entry, thread.coordinator !== undefined)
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

const isEmpty = ({ timeline, streaming, status }: ThreadDetail) =>
  timeline.length === 0 && !streaming && status !== 'Running'

export const conversation = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  markRead: boolean,
  label = 'Conversation timeline',
) => {
  const timeline = h.section
    .key(thread.id)
    .class('timeline')
    .attr('aria-label', label)
    .children(
      h.div.class('timeline-content').children(
        isEmpty(thread)
          ? h.p.class('workspace-notice').children('No messages in this thread.')
          : thread.timeline.map((entry) => entryView(h, thread, entry)),
        thread.streaming &&
          h.p
            .key('streaming')
            .class('message message-assistant')
            .attrs({ 'aria-label': 'Assistant', 'aria-busy': 'true' })
            .children(thread.streaming),
        thread.status === 'Running' &&
          WorkingLine(h, {
            key: `working-${thread.id}`,
            props: {
              activity: runActivity(thread),
              retryAt: retryWait(thread),
              startedAt: thread.runStartedAt,
            },
          }),
      ),
    )

  return markRead && thread.sequence > 0
    ? timeline.onMount(AcknowledgeThreadRead({ id: thread.id, sequence: thread.sequence }))
    : timeline
}
