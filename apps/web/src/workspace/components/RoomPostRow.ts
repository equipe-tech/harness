import type { ThreadId } from '@harness/contracts/ids'
import { mentionsFit } from '@harness/contracts/mention'
import type { Mention, SubmittedMention } from '@harness/contracts/mention'
import type { RoomFailure, RoomPost, RoomDelivery, RoomPostId } from '@harness/contracts/room'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Function } from 'effect'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'

import { messageLinkParts } from '../message-links.ts'
import { roomPostFailureText, roomResendFailureText } from '../room-failure.ts'
import type { RoomRow } from '../room-log-rows.ts'
import type { OutgoingPost } from '../room-panel.ts'
import { CopyButton } from './CopyButton.ts'
import { externalLink } from './ExternalLink.ts'
import { mentionChip, mentionParts } from './MentionChip.ts'
import { clockTime, messageTime } from './MessageTime.ts'
import { threadAnchor } from './ThreadLink.ts'
import { previewEnd, PromptFold } from './UserMessage.ts'

type Threads = ReadonlyArray<ThreadSummary>

type Pick<M> = (thread: ThreadId) => M

type Outgoing = typeof OutgoingPost.Type

const titles = Function.memoize(
  (threads: Threads) => new Map(threads.map(({ id, title }) => [id, title])),
)

const deleted = 'Deleted thread'
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })
const names = new Intl.ListFormat('en', { type: 'conjunction' })
const small = buttonClass({ variant: 'secondary', size: 'xs' })

export const roomThreadTitle = (threads: Threads, id: ThreadId) =>
  titles(threads).get(id) ?? deleted

const link = <M>(h: Html.H<M>, threads: Threads, picked: Pick<M>, id: ThreadId, chip = false) => {
  const name = titles(threads).get(id)

  if (name === undefined) {
    return deleted
  }

  return threadAnchor(h, id, picked(id)).children(
    chip ? mentionChip(h, 'conversation', icon(h, 'thought'), name) : name,
  )
}

const urlParts = <M>(h: Html.H<M>, text: string, end: number) => {
  let remaining = end

  return messageLinkParts(text).map((part) => {
    const label = typeof part === 'string' ? part : part._tag === 'Url' ? part.url : part.label
    const shown = label.slice(0, Math.max(0, remaining))

    remaining -= label.length

    return typeof part !== 'string' && part._tag === 'Url' && remaining >= 0
      ? externalLink(h, part.url, part.url)
      : shown
  })
}

const marksOf = (text: string, marks: ReadonlyArray<SubmittedMention>): ReadonlyArray<Mention> =>
  mentionsFit(text, marks, [])
    ? marks.flatMap(({ start, end, target }) =>
        target._tag === 'Thread' ? [{ start, end, target }] : [],
      )
    : []

type Marked<M> = {
  readonly threads: Threads
  readonly picked: Pick<M>
  readonly marks: ReadonlyArray<SubmittedMention>
}

const bodyParts = <M>(
  h: Html.H<M>,
  text: string,
  marked: Marked<M> | undefined,
  end = text.length,
) => {
  if (!marked) {
    return urlParts(h, text, end)
  }

  const parts: Array<string | View.Content<M>> = []
  let start = 0

  for (const part of mentionParts(text, marksOf(text, marked.marks))) {
    if (start >= end) {
      break
    }

    if (typeof part === 'string') {
      parts.push(...urlParts(h, part, end - start))

      start += part.length
    } else if (part.mention.target._tag === 'Thread') {
      parts.push(link(h, marked.threads, marked.picked, part.mention.target.thread, true))

      start = part.mention.end
    }
  }

  return parts
}

export const roomPostBody = <M>(
  h: Html.H<M>,
  key: string,
  text: string,
  marked?: Marked<M>,
  copyLabel = 'Copy post',
) => {
  const limit = previewEnd(text)

  const content = (id?: string, end?: number) =>
    h.div
      .class('room-text')
      .attr('id', id)
      .children(bodyParts(h, text, marked, end), end !== undefined && '…')

  return h.div.class('room-content').children(
    limit === undefined
      ? content()
      : PromptFold(h, {
          key: `body-${key}`,
          props: { fold: `post-${key}`, open: false },
          view: ({ expanded, id, toggle }) =>
            h.div.children(
              content(id, expanded ? undefined : limit),
              toggle(h.button)
                .class(buttonClass({ variant: 'ghost', size: 'xs' }))
                .children(expanded ? 'Show less' : 'Show more'),
            ),
        }),
    CopyButton(h, { key: `copy-${key}`, props: { text, label: copyLabel } }),
  )
}

const recipients = (mentions: ReadonlyArray<ThreadId>, threads: Threads) =>
  mentions.length ? ` to ${names.format(mentions.map((id) => roomThreadTitle(threads, id)))}` : ''

export const roomPostLabel = ({ author, mentions, at }: RoomPost, threads: Threads) => {
  const name = author._tag === 'User' ? 'You' : roomThreadTitle(threads, author.thread)

  return `${name}${recipients(mentions, threads)}, ${clockTime(at)}`
}

const addressed = <M>(
  h: Html.H<M>,
  mentions: ReadonlyArray<ThreadId>,
  threads: Threads,
  picked: Pick<M>,
) =>
  mentions.length > 0 &&
  h.span.class('room-to').children(
    ' to ',
    mentions.slice(0, 3).flatMap((id, i) => [i > 0 && ', ', link(h, threads, picked, id)]),
    mentions.length > 3 && ` and ${mentions.length - 3} more`,
  )

const heading = <M>(
  h: Html.H<M>,
  post: RoomPost,
  threads: Threads,
  members: Threads,
  picked: Pick<M>,
) => {
  const { author, mentions, at } = post

  return h.div
    .class('room-by')
    .children(
      h.span.children(
        h.strong.children(author._tag === 'User' ? 'You' : link(h, threads, picked, author.thread)),
        author._tag === 'Thread' &&
          titles(threads).has(author.thread) &&
          !titles(members).has(author.thread) &&
          ' left the group',
        addressed(h, mentions, threads, picked),
      ),
      messageTime(h, at),
    )
}

const failure = {
  Stopped: (name: string) => `You stopped ${name} before this arrived.`,
  Checkout: (name: string) =>
    `${name} can’t start because its folder is not available. Open the thread to fix it.`,
  Settings: (name: string) =>
    `${name} can’t start with its model or account. Open the thread to change it.`,
  Withdrawn: (name: string) => `The message to ${name} was taken back before it started.`,
  Unavailable: (name: string) => `Could not reach ${name}.`,
}

const problem = ({ state, reason }: RoomDelivery, name: string) => {
  switch (state) {
    case 'Question':
      return `${name} has an open question. Answer it, then send again.`
    case 'Left':
      return `${name} left the group.`
    case 'Failed':
      return failure[reason ?? 'Unavailable'](name)
    default:
      return undefined
  }
}

const retryable = ({ thread, state, reason }: RoomDelivery, members: Threads) =>
  state === 'Question' ||
  (state === 'Failed' && reason !== 'Withdrawn') ||
  (state === 'Left' && titles(members).has(thread))

type Actions<M> = {
  readonly picked: Pick<M>
  readonly resend: M
  readonly hint: string | undefined
  readonly error: RoomFailure | null
}

const delivered = <M>(
  h: Html.H<M>,
  deliveries: ReadonlyArray<RoomDelivery>,
  threads: Threads,
  members: Threads,
  { resend, hint, error }: Actions<M>,
) => {
  const byState = Map.groupBy(deliveries, ({ state }) => state)

  const listed = (state: RoomDelivery['state']) =>
    names.format(byState.get(state)?.map(({ thread }) => roomThreadTitle(threads, thread)) ?? [])

  return h.div.class('room-sent').children(
    deliveries.length === 0 && 'No message sent. Members read it when they next work.',
    byState.has('Sending') && h.span.children(`Waiting to reach ${listed('Sending')}…`),
    byState.has('Sent') && h.span.children(`Sent to ${listed('Sent')}.`),
    deliveries.map((delivery) => {
      const line = problem(delivery, roomThreadTitle(threads, delivery.thread))

      return line && h.span.key(delivery.thread).children(line)
    }),
    error &&
      h.span
        .attr('role', 'alert')
        .children(roomResendFailureText(error, (id) => roomThreadTitle(threads, id))),
    !byState.has('Sending') &&
      deliveries.some((delivery) => retryable(delivery, members)) &&
      h.button
        .class(small)
        .attrs({ type: 'button', disabled: hint && '', ...describedHint(hint) })
        .on('click', () => (hint ? undefined : resend))
        .children('Send again'),
  )
}

export const roomPostRow = <M>(
  h: Html.H<M>,
  { post, consecutive, newDay }: RoomRow,
  threads: Threads,
  members: Threads,
  actions: Actions<M>,
) => {
  const marked =
    post.author._tag === 'User' && post.marks
      ? { marks: post.marks, threads, picked: actions.picked }
      : undefined

  return h.div.children(
    newDay && h.div.class('room-day').children(date.format(post.at)),
    consecutive
      ? h.div.class('room-follow-time').children(messageTime(h, post.at))
      : heading(h, post, threads, members, actions.picked),
    roomPostBody(h, post.id, post.text, marked),
    post.author._tag === 'User' && delivered(h, post.deliveries ?? [], threads, members, actions),
  )
}

const addressedThreads = Function.memoize(({ request }: Outgoing) => [
  ...new Set(
    request.mentions.flatMap(({ target }) => (target._tag === 'Thread' ? [target.thread] : [])),
  ),
])

export const outgoingLabel = (outgoing: Outgoing, threads: Threads) =>
  `You${recipients(addressedThreads(outgoing), threads)}`

export const roomPostActionKey = (post: RoomPostId, edit: boolean) =>
  `room-post:${post}:${edit ? 'edit' : 'discard'}`

export const outgoingRoomPost = <M>(
  h: Html.H<M>,
  outgoing: Outgoing,
  threads: Threads,
  picked: Pick<M>,
  actions: {
    readonly retry: M
    readonly edit: M
    readonly discard: M
    readonly hint: string | undefined
    readonly editHint: string | undefined
  },
) => {
  const { request, reason, status, unconfirmed } = outgoing
  const { hint, editHint } = actions

  return [
    h.div
      .class('room-by')
      .children(
        h.span.children(
          h.strong.children('You'),
          addressed(h, addressedThreads(outgoing), threads, picked),
        ),
      ),
    roomPostBody(h, request.post, request.text, { marks: request.mentions, threads, picked }),
    h.div.class('room-sent').children(
      status !== 'Failed'
        ? 'Sending…'
        : [
            h.span
              .attr('role', 'alert')
              .children(roomPostFailureText(reason, (id) => roomThreadTitle(threads, id))),
            h.div.class('room-post-actions').children(
              reason?.reason !== 'Changed' &&
                h.button
                  .class(small)
                  .attrs({ type: 'button', disabled: hint && '', ...describedHint(hint) })
                  .on('click', () => (hint ? undefined : actions.retry))
                  .children('Retry'),
              !unconfirmed &&
                h.button
                  .class(small)
                  .attrs({ type: 'button', disabled: editHint && '', ...describedHint(editHint) })
                  .attr('data-room-post-action', roomPostActionKey(request.post, true))
                  .on('click', () => (editHint ? undefined : actions.edit))
                  .children('Edit'),
              !unconfirmed &&
                h.button
                  .class(small)
                  .attr('type', 'button')
                  .attr('data-room-post-action', roomPostActionKey(request.post, false))
                  .on('click', actions.discard)
                  .children('Discard'),
            ),
          ],
    ),
  ]
}
