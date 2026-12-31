import type { ThreadId } from '@harness/contracts/ids'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { threadHref } from '../thread-reference-links.ts'
import { messageTime } from './MessageTime.ts'
import { roomPostBody } from './RoomPostRow.ts'
import { linkTarget, threadAnchor } from './ThreadLink.ts'
import type { ThreadLinks } from './ThreadLink.ts'
import { PromptFold } from './UserMessage.ts'

type Read = Extract<TimelineEntry, { _tag: 'RoomPosts' }>

const authorName = <M>(
  h: Html.H<M>,
  author: ThreadId | null,
  links: ThreadLinks<M> | undefined,
) => {
  if (author === null) {
    return 'You'
  }

  const target = linkTarget(links, author)

  if (!links || !target) {
    return 'Deleted thread'
  }

  const anchor = target.reachable
    ? threadAnchor(h, author, links.pick({ id: author, from: links.from }))
    : h.a.attr('href', threadHref(author))

  return anchor.children(target.title)
}

const readPost = <M>(
  h: Html.H<M>,
  { sequence, author, postedAt, text }: Read['posts'][number],
  fold: string,
  links: ThreadLinks<M> | undefined,
) =>
  h.div
    .key(String(sequence))
    .class('room-post')
    .children(
      h.div
        .class('room-by')
        .children(
          h.strong.children(authorName(h, author, links)),
          author !== null &&
            linkTarget(links, author)?.archived &&
            h.span.children('left the group'),
          messageTime(h, postedAt),
        ),
      roomPostBody(h, `${fold}-${sequence}`, text),
    )

const skipped = (older: number) =>
  older === 1 ? '1 older post is not shown here.' : `${older} older posts are not shown here.`

export const roomPostsRow = <M>(
  h: Html.H<M>,
  { sequence, posts, older }: Read,
  owner: ThreadId,
  links: ThreadLinks<M> | undefined,
) => {
  const fold = `room-read-${owner}-${sequence}`

  const title =
    posts.length === 1 ? 'Read 1 post in the room' : `Read ${posts.length} posts in the room`

  return PromptFold(h, {
    key: fold,
    props: { fold, open: false },
    view: ({ expanded, id, toggle }) =>
      h.section
        .key(String(sequence))
        .class('thread-request message')
        .attr('data-entry', String(sequence))
        .children(
          h.div
            .class('thread-request-heading')
            .children(
              toggle(h.button)
                .class('thread-request-toggle')
                .children(
                  icon(h, 'thought'),
                  h.span.class('thread-request-title truncate').children(title),
                ),
              icon(h, expanded ? 'chevronUp' : 'chevronDown'),
            ),
          h.div
            .class('thread-request-body')
            .attrs({ id, hidden: expanded ? undefined : '' })
            .children(
              expanded && posts.map((post) => readPost(h, post, fold, links)),
              expanded && older > 0 && h.p.class('thread-request-note').children(skipped(older)),
            ),
        ),
  })
}
