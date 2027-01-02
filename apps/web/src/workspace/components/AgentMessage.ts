import type { ThreadId } from '@harness/contracts/ids'
import { requestFailureText } from '@harness/contracts/request-failure'
import type { ThreadSummary, TimelineEntry } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { threadStatus } from '#components/ThreadStatus'

import { requestOutcome } from '../request-outcome.ts'
import { waitText } from '../thread-summary.ts'
import type { Message } from '../turns.ts'
import { CopyButton } from './CopyButton.ts'
import { messageMarkdown } from './MessageMarkdown.ts'
import { messageTime } from './MessageTime.ts'
import { linkTarget, threadAnchor } from './ThreadLink.ts'
import type { ThreadLinks } from './ThreadLink.ts'
import { PromptFold } from './UserMessage.ts'

type Request = Extract<TimelineEntry, { _tag: 'ThreadRequest' }>

type Notice = Extract<TimelineEntry, { _tag: 'ThreadNotice' }>

type AgentEntry = Request | Notice | Message

type State = { readonly label: string; readonly glyph: ThreadSummary['status'] }

const states: Record<Request['status'], State> = {
  queued: { label: 'Queued', glyph: 'Idle' },
  running: { label: 'Running', glyph: 'Running' },
  waiting: { label: 'Waiting', glyph: 'Waiting' },
  completed: { label: 'Completed', glyph: 'Done' },
  failed: { label: 'Failed', glyph: 'Failed' },
  cancelled: { label: 'Cancelled', glyph: 'Idle' },
  paused: { label: 'Paused', glyph: 'Idle' },
  taken_over: { label: 'Taken over', glyph: 'Idle' },
  unavailable: { label: 'Unavailable', glyph: 'Idle' },
}

type Exchange = {
  readonly kind: string
  readonly outbound: boolean
  readonly thread: ThreadId | undefined
  readonly states: ReadonlyArray<State>
  readonly failure: string | undefined
  readonly waits?: string | undefined
  readonly text: string
}

const receivedExchange = ({ origin, queued, text }: Message): Exchange => {
  const received = { outbound: false, thread: origin?.thread, failure: undefined }
  const delivery = queued ? [states.queued] : []

  if (origin?.kind !== 'Outcome') {
    return { ...received, kind: 'Request from', states: delivery, text }
  }

  const outcome = requestOutcome(text)

  return {
    ...received,
    kind: 'Result from',
    states: outcome ? [states[outcome.status], ...delivery] : delivery,
    failure: outcome?.reason,
    text: outcome ? (outcome.answer ?? '') : text,
  }
}

const requestState = (entry: Request): State => {
  const state = states[entry.status]

  return { ...state, label: waitText(entry) ?? state.label }
}

const sentExchange = (entry: Request): Exchange => ({
  kind: 'Request to',
  outbound: true,
  thread: entry.target,
  states: [requestState(entry)],
  failure: entry.reason && requestFailureText(entry.reason),
  waits: entry.waitingFor && `Waiting for ${entry.waitingFor.join(', ')}`,
  text: entry.text,
})

const noticeExchange = ({ source, queued, text }: Notice): Exchange => ({
  kind: 'Notice from',
  outbound: false,
  thread: source,
  states: queued ? [states.queued] : [],
  failure: undefined,
  text,
})

const exchangeOf = (entry: AgentEntry): Exchange => {
  switch (entry._tag) {
    case 'ThreadRequest':
      return sentExchange(entry)
    case 'ThreadNotice':
      return noticeExchange(entry)
    case 'Message':
      return receivedExchange(entry)
  }
}

export const exchangeText = (entry: AgentEntry) => exchangeOf(entry).text

const foldOf = (entry: AgentEntry) => {
  if (entry._tag === 'ThreadNotice') {
    return entry.notice
  }

  return entry._tag === 'Message' && entry.inputId !== undefined
    ? `input:${entry.inputId}`
    : String(entry.sequence)
}

const excerptLength = 200

const excerpt = (text: string) =>
  (/\S[^\n]*/u.exec(text)?.[0] ?? '')
    .slice(0, excerptLength)
    .replace(/^(?:#{1,6}|[>*-])\s+/u, '')
    .replaceAll(/\*\*|`/gu, '')

const threadTitle = (
  target: ThreadLinks<unknown>['threads'][string] | undefined,
  thread: ThreadId | undefined,
) => {
  if (thread === undefined) {
    return 'Agent'
  }

  if (!target) {
    return 'Unavailable thread'
  }

  return target.archived ? `${target.title} (archived)` : target.title
}

const threadAction = <M>(
  h: Html.H<M>,
  thread: ThreadId | undefined,
  links: ThreadLinks<M> | undefined,
) => {
  const target = linkTarget(links, thread)

  return (
    thread !== undefined &&
    links !== undefined &&
    target?.reachable === true &&
    threadAnchor(h, thread, links.pick({ id: thread, from: links.from }))
      .class(buttonClass({ variant: 'ghost', size: 'xs' }))
      .children(icon(h, 'arrowRight'), 'Open thread')
  )
}

const requestText = <M>(
  h: Html.H<M>,
  sequence: number,
  { outbound, thread, text }: Exchange,
  owner: ThreadId,
  links: ThreadLinks<M> | undefined,
) => {
  const listed = thread !== undefined && links?.threads[thread] !== undefined
  const author = outbound ? owner : listed ? thread : undefined
  const origin = author === undefined ? 'UnlistedAgent' : 'Agent'

  return messageMarkdown(
    h,
    author ?? owner,
    String(sequence),
    text,
    -sequence,
    origin,
    links?.pick,
  ).attr('data-thread-find-text', '')
}

const requestDetail = <M>(
  h: Html.H<M>,
  { sequence }: AgentEntry,
  exchange: Exchange,
  owner: ThreadId,
  sentAt: number | null,
  links: ThreadLinks<M> | undefined,
) => {
  const { thread, failure, waits, text } = exchange

  return [
    failure !== undefined && h.p.class('thread-request-note').children(failure),
    waits !== undefined && h.p.class('thread-request-note').children(waits),
    text !== '' && requestText(h, sequence, exchange, owner, links),
    h.div.class('thread-request-actions').children(
      threadAction(h, thread, links),
      text !== '' &&
        CopyButton(h, {
          key: `copy-${owner}-${sequence}`,
          props: { text, label: 'Copy message' },
        }),
      sentAt !== null && messageTime(h, sentAt),
    ),
  ]
}

export const agentMessage = <M>(
  h: Html.H<M>,
  entry: AgentEntry,
  owner: ThreadId,
  sentAt: number | null,
  links: ThreadLinks<M> | undefined,
  open: boolean,
) => {
  const { sequence } = entry
  const exchange = exchangeOf(entry)
  const { kind, outbound, thread, failure, text } = exchange
  const fold = foldOf(entry)
  const title = threadTitle(linkTarget(links, thread), thread)

  return PromptFold(h, {
    key: `request-${owner}-${fold}`,
    props: { fold, open },
    view: ({ expanded, id, toggle }) =>
      h.section
        .key(String(sequence))
        .class('thread-request message')
        .attrs({
          'aria-label': outbound ? 'Outgoing request' : 'Agent message',
          'data-entry': String(sequence),
        })
        .children(
          h.div.class('thread-request-heading').children(
            toggle(h.button)
              .class('thread-request-toggle')
              .attrs({
                'aria-label': `${kind} ${title}`,
                title,
                'data-thread-find-reveal': expanded ? undefined : 'row',
              })
              .children(
                icon(h, outbound ? 'outgoing' : 'incoming'),
                h.span
                  .class('thread-request-title truncate')
                  .children(entry._tag === 'ThreadNotice' ? `${kind} ${title}` : title),
                !expanded &&
                  h.span
                    .class('thread-request-excerpt truncate')
                    .children(failure ?? excerpt(text)),
              ),
            exchange.states.map(({ glyph, label }) =>
              h.span
                .key(label)
                .class('thread-request-state')
                .attr('role', 'status')
                .children(threadStatus(h, glyph), h.span.class('truncate').children(label)),
            ),
            icon(h, expanded ? 'chevronUp' : 'chevronDown'),
          ),
          h.div
            .class('thread-request-body')
            .attrs({ id, hidden: expanded ? undefined : '' })
            .children(expanded && requestDetail(h, entry, exchange, owner, sentAt, links)),
        ),
  })
}
