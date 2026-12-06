import { ThreadId } from '@harness/contracts/ids'
import { attachmentWithholdingNotice } from '@harness/contracts/input-attachment'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Schedule, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { WorkspaceClient, workspaceFailure } from '../services/WorkspaceClient.ts'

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

type Entry = ThreadDetail['timeline'][number]

type Tool = Extract<Entry, { _tag: 'Tool' }>

const toolRow = <M>(h: Html.H<M>, entry: Tool) =>
  h.li
    .key(String(entry.sequence))
    .class('tool-row')
    .children(
      h.span.class('tool-sequence').children(String(entry.sequence).padStart(3, '0')),
      h.span.class('tool-name').children(entry.name),
      h.span.class('tool-detail').children(entry.detail),
      h.span.class('tool-result').children(entry.result),
    )

const timelineContent = <M>(h: Html.H<M>, items: ReadonlyArray<Entry>) => {
  const blocks: Array<View.Children<M, never>[number]> = []
  let tools: Array<Tool> = []

  const flush = () => {
    const first = tools[0]

    if (first) {
      blocks.push(
        h.ul
          .key(String(first.sequence))
          .class('tool-log')
          .attr('aria-label', 'Tool calls')
          .children(tools.map((entry) => toolRow(h, entry))),
      )
    }

    tools = []
  }

  for (const entry of items) {
    if (entry._tag === 'Tool') {
      tools.push(entry)
    } else {
      flush()

      if (entry._tag === 'AttachmentsWithheld') {
        blocks.push(
          h.p
            .key(String(entry.sequence))
            .class('workspace-notice')
            .children(attachmentWithholdingNotice(entry.names)),
        )

        continue
      }

      blocks.push(
        h.p
          .key(String(entry.sequence))
          .class(`message message-${entry.role.toLowerCase()}`)
          .attrs({ 'aria-label': entry.role })
          .children(
            entry.text,
            entry.attachments?.map(({ name }) => `\n${name}`),
          ),
      )
    }
  }

  flush()

  return blocks
}

export const conversation = <M>(h: Html.H<M>, thread: ThreadDetail, markRead: boolean) => {
  const timeline = h.section
    .key(thread.id)
    .class('timeline')
    .attr('aria-label', 'Conversation timeline')
    .children(
      h.div
        .class('timeline-content')
        .children(
          thread.timeline.length === 0 && !thread.streaming
            ? h.p.class('workspace-notice').children('No messages in this thread.')
            : timelineContent(h, thread.timeline),
          thread.streaming &&
            h.p
              .key('streaming')
              .class('message message-assistant')
              .attrs({ 'aria-label': 'Assistant', 'aria-busy': 'true' })
              .children(thread.streaming),
        ),
    )

  return markRead && thread.sequence > 0
    ? timeline.onMount(AcknowledgeThreadRead({ id: thread.id, sequence: thread.sequence }))
    : timeline
}
