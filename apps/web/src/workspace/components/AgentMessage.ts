import type { InputId, ThreadId } from '@harness/contracts/ids'
import { threadReferenceId } from '@harness/contracts/mention'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { messageTime } from './MessageTime.ts'

type Request = Extract<TimelineEntry, { _tag: 'ThreadRequest' }>

export type ThreadLinks<M> = (
  id: ThreadId,
) => { readonly title: string; readonly picked?: M } | undefined

const statuses: Record<Request['status'], string> = {
  queued: 'Queued',
  running: 'Running',
  waiting: 'Waiting',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  paused: 'Paused',
  taken_over: 'Taken over',
  unavailable: 'Unavailable',
}

const direction = <M>(
  h: Html.H<M>,
  links: ThreadLinks<M> | undefined,
  prefix: string,
  id: ThreadId,
  request: InputId,
) => {
  const target = links?.(id)

  if (!target) {
    return h.span.attr('title', request).children(`${prefix} unavailable thread`)
  }

  const { title, picked } = target

  if (picked === undefined) {
    return h.span.attr('title', request).children(`${prefix} ${title} (archived)`)
  }

  return h.a
    .attrs({ href: `?thread=${threadReferenceId(id)}`, title: request })
    .on(
      'click',
      ({ button, ctrl, meta, shift, alt }) =>
        button === 0 && !ctrl && !meta && !shift && !alt ? picked : undefined,
      { preventDefault: true },
    )
    .children(`${prefix} ${title}`)
}

const heading = <M>(
  h: Html.H<M>,
  entry: Request | Extract<TimelineEntry, { _tag: 'Message' }>,
  links: ThreadLinks<M> | undefined,
) => {
  if (entry._tag === 'ThreadRequest') {
    return direction(h, links, 'Request to', entry.target, entry.request)
  }

  const { origin } = entry

  return origin
    ? direction(h, links, `${origin.kind} from`, origin.thread, origin.request)
    : 'Agent'
}

export const agentMessage = <M>(
  h: Html.H<M>,
  entry: Request | Extract<TimelineEntry, { _tag: 'Message' }>,
  sentAt: number | null,
  links: ThreadLinks<M> | undefined,
) => {
  const outbound = entry._tag === 'ThreadRequest'
  const status = outbound ? statuses[entry.status] : entry.queued ? 'Queued' : undefined

  return h.section
    .key(String(entry.sequence))
    .class('answer-card message')
    .attrs({
      'aria-label': outbound ? 'Outgoing request' : 'Agent message',
      'data-entry': String(entry.sequence),
    })
    .children(
      h.p
        .class('answer-heading agent-heading')
        .children(
          heading(h, entry, links),
          status && h.span.class('message-queued').attr('role', 'status').children(status),
          sentAt !== null && messageTime(h, sentAt),
        ),
      h.p.class('answer-text').children(entry.text),
    )
}
