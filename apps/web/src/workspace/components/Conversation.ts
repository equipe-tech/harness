import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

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
      h.span
        .class(entry.succeeded ? 'tool-result tool-success' : 'tool-result')
        .children(entry.result),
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

      blocks.push(
        h.p
          .key(String(entry.sequence))
          .class(`message message-${entry.role.toLowerCase()}`)
          .attrs({ 'aria-label': entry.role })
          .children(entry.text),
      )
    }
  }

  flush()

  return blocks
}

export const conversation = <M>(h: Html.H<M>, thread: ThreadDetail) =>
  h.section
    .key(thread.id)
    .class('timeline')
    .attr('aria-label', 'Conversation timeline')
    .children(
      h.div
        .class('timeline-content')
        .children(
          thread.timeline.length > 0
            ? timelineContent(h, thread.timeline)
            : h.p.class('workspace-notice').children('No messages in this thread.'),
        ),
    )
