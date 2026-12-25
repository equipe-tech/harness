import type { ThreadId } from '@harness/contracts/ids'
import { pullRequestTextLimit } from '@harness/contracts/pull-request-detail'
import type { PullRequestActivity } from '@harness/contracts/pull-request-detail'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { inputClass } from '#components/Input'

import { fileName } from '../file-mentions.ts'
import { ReplyField } from '../pull-request-page-fields.ts'
import type { PageActions, PageView } from '../pull-request-page-view.ts'
import {
  changeOf,
  commentSlot,
  replySlot,
  resolveSlot,
  sendingChange,
} from '../pull-request-page.ts'
import type { PullRequestPage } from '../pull-request-page.ts'
import { placeLabel } from '../pull-request-verdict.ts'
import { activityAge } from '../thread-summary.ts'
import { outbound } from './ExternalLink.ts'
import { messageMarkdown } from './MessageMarkdown.ts'
import { initial } from './PullRequestFacts.ts'

type Conversation = Extract<PullRequestActivity, { _tag: 'Conversation' }>

type Remark = Conversation['comments'][number]

const authorOf = (author: string | null) => author ?? 'ghost'

const timeOf = <M>(h: Html.H<M>, at: number, now: number | null) =>
  now !== null &&
  h.time
    .class('page-time')
    .attr('datetime', new Date(at).toISOString())
    .children(activityAge(at, now))

export const remarkBody = <M>(h: Html.H<M>, thread: ThreadId, scope: string, text: string) =>
  h.div.class('page-markdown').children(h.lazy(messageMarkdown<M>, thread, scope, text, 0))

const remark = <M>(
  h: Html.H<M>,
  view: PageView,
  { id, author, body, at }: Remark,
  place?: string,
) =>
  h.div
    .key(id)
    .class('page-remark')
    .children(
      h.div
        .class('page-byline')
        .children(
          initial(h, authorOf(author)),
          h.span.class('page-author').children(authorOf(author)),
          place !== undefined && h.span.class('page-place truncate').children(place),
          timeOf(h, at, view.now),
        ),
      remarkBody(h, view.id, `pull-request-${id}`, body),
    )

const failure = <M>(h: Html.H<M>, page: PullRequestPage, slot: string) => {
  const change = changeOf(page, slot)

  return (
    change?.status === 'Failed' &&
    h.p.key('failure').class('environment-alert').attr('role', 'alert').children(change.detail)
  )
}

const replyForm = <M>(
  h: Html.H<M>,
  { page, target, live }: PageView,
  conversation: string,
  actions: PageActions<M>,
) => {
  const slot = replySlot(conversation)
  const text = page.texts[slot] ?? ''
  const body = text.trim()
  const sending = sendingChange(page, slot)

  return h.div
    .key('reply')
    .class('page-form')
    .children(
      h.textarea
        .ref(ReplyField)
        .class(inputClass({}))
        .attrs({
          'aria-label': 'Reply',
          placeholder: 'Reply on GitHub',
          rows: '3',
          maxlength: String(pullRequestTextLimit),
          readonly: sending ? '' : undefined,
        })
        .value(text)
        .on('input', ({ value }) => actions.edited(slot, value)),
      failure(h, page, slot),
      h.div.class('page-controls').children(
        h.button
          .class(buttonClass({ size: 'xs' }))
          .attrs({ type: 'button', 'aria-busy': `${sending}` })
          .disabled(sending || body === '' || !live)
          .on('click', actions.changed(target, slot, { _tag: 'Reply', conversation, body }))
          .children('Reply'),
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs' }))
          .attr('type', 'button')
          .on('click', actions.replied(null))
          .children('Cancel'),
      ),
    )
}

const resolveButton = <M>(
  h: Html.H<M>,
  { page, target, live }: PageView,
  { id, resolved }: Conversation,
  actions: PageActions<M>,
) => {
  const slot = resolveSlot(id)
  const sending = sendingChange(page, slot)

  return h.button
    .key('resolve')
    .class(buttonClass({ variant: 'ghost', size: 'xs' }))
    .attrs({ type: 'button', 'aria-busy': `${sending}` })
    .disabled(sending || !live)
    .on(
      'click',
      actions.changed(target, slot, { _tag: 'Resolve', conversation: id, resolved: !resolved }),
    )
    .children(resolved ? 'Reopen' : 'Resolve')
}

const conversationActions = <M>(
  h: Html.H<M>,
  view: PageView,
  conversation: Conversation,
  actions: PageActions<M>,
) => {
  const { id, path } = conversation

  return h.div
    .key('actions')
    .class('page-controls')
    .children(
      view.linked.current &&
        h.button
          .key('agent')
          .class(buttonClass({ variant: 'secondary', size: 'xs' }))
          .attr('type', 'button')
          .disabled(!view.live)
          .on('click', actions.helped(id))
          .children('Send to agent'),
      h.button
        .key('reply')
        .class(buttonClass({ variant: 'ghost', size: 'xs' }))
        .attr('type', 'button')
        .disabled(!view.live)
        .on('click', actions.replied(id))
        .children('Reply'),
      h.button
        .key('diff')
        .class(buttonClass({ variant: 'ghost', size: 'xs' }))
        .attr('type', 'button')
        .on('click', actions.openedDiff(path))
        .children('Open in diff'),
      resolveButton(h, view, conversation, actions),
    )
}

const remarks = <M>(
  h: Html.H<M>,
  view: PageView,
  conversation: Conversation,
  actions: PageActions<M>,
  place?: string,
) => [
  conversation.comments.map((entry, index) =>
    remark(h, view, entry, index === 0 ? place : undefined),
  ),
  conversation.omitted > 0 &&
    h.p
      .class('environment-note')
      .children(
        `and ${conversation.omitted} more ${conversation.omitted === 1 ? 'reply' : 'replies'}`,
      ),
  failure(h, view.page, resolveSlot(conversation.id)),
  view.page.reply === conversation.id
    ? replyForm(h, view, conversation.id, actions)
    : conversationActions(h, view, conversation, actions),
]

const conversationEntry = <M>(
  h: Html.H<M>,
  view: PageView,
  conversation: Conversation,
  actions: PageActions<M>,
) => {
  const { id, path, line, resolved, outdated, comments } = conversation
  const place = placeLabel({ path: view.wide ? path : fileName(path), line })

  if (!resolved) {
    return h.li
      .key(id)
      .class('page-conversation')
      .children(
        ...remarks(h, view, conversation, actions, outdated ? `${place} · Outdated` : place),
      )
  }

  return h.li
    .key(id)
    .children(
      h.details
        .class('page-conversation page-resolved')
        .children(
          h.summary.children(
            icon(h, 'circleCheck'),
            h.span.class('page-author').children(authorOf(comments[0].author)),
            h.span.class('page-place truncate').children(place),
            h.span.class('page-time').children('Resolved'),
          ),
          ...remarks(h, view, conversation, actions),
        ),
    )
}

const reviewVerbs = {
  Approved: 'approved',
  ChangesRequested: 'requested changes',
  Commented: 'reviewed',
}

const event = <M>(
  h: Html.H<M>,
  view: PageView,
  entry: Extract<PullRequestActivity, { _tag: 'Commit' | 'Review' }>,
) => {
  const { url } = view.linked.pullRequest
  const commit = entry._tag === 'Commit'

  return h.li
    .key(entry.id)
    .class('page-event')
    .children(
      h.div.class('page-byline').children(
        icon(h, commit ? 'commit' : 'thought'),
        h.span.class('page-author').children(authorOf(entry.author)),
        h.span.children(commit ? 'committed' : reviewVerbs[entry.state]),
        commit &&
          h.a
            .class('page-place truncate')
            .attrs({ ...outbound, href: `${url}/commits/${entry.id}`, title: entry.headline })
            .children(entry.id.slice(0, 7)),
        timeOf(h, entry.at, view.now),
      ),
      entry._tag === 'Review' &&
        entry.body.trim() !== '' &&
        remarkBody(h, view.id, `pull-request-${entry.id}`, entry.body),
    )
}

const activityEntry = <M>(
  h: Html.H<M>,
  view: PageView,
  entry: PullRequestActivity,
  actions: PageActions<M>,
) => {
  switch (entry._tag) {
    case 'Conversation':
      return conversationEntry(h, view, entry, actions)
    case 'Comment':
      return h.li
        .key(entry.id)
        .class('page-conversation')
        .children(remark(h, view, entry))
    default:
      return event(h, view, entry)
  }
}

export const pullRequestActivity = <M>(h: Html.H<M>, view: PageView, actions: PageActions<M>) => {
  const { detail } = view

  return (
    detail !== null &&
    h.section
      .key('activity')
      .class('page-section')
      .attr('aria-label', 'Activity')
      .children(
        h.h3.children('Activity'),
        detail.activity.length === 0
          ? h.p.class('environment-note').children('No activity yet')
          : h.ol
              .class('page-activity')
              .children(detail.activity.map((entry) => activityEntry(h, view, entry, actions))),
        detail.omitted &&
          h.a
            .class('environment-note')
            .attrs({ ...outbound, href: view.linked.pullRequest.url })
            .children('Older activity is on GitHub'),
      )
  )
}

export const commentForm = <M>(
  h: Html.H<M>,
  { page, key, target, live }: PageView,
  actions: PageActions<M>,
) => {
  const slot = commentSlot(key)
  const text = page.texts[slot] ?? ''
  const body = text.trim()
  const sending = sendingChange(page, slot)

  return h.div
    .key(slot)
    .class('page-form')
    .children(
      h.textarea
        .class(inputClass({}))
        .attrs({
          'aria-label': 'Comment on the pull request',
          placeholder: 'Leave a comment on GitHub',
          rows: body === '' ? '1' : '4',
          maxlength: String(pullRequestTextLimit),
          readonly: sending || !live ? '' : undefined,
        })
        .value(text)
        .on('input', ({ value }) => actions.edited(slot, value)),
      failure(h, page, slot),
      body !== '' &&
        h.div
          .key('send')
          .class('page-controls')
          .children(
            h.button
              .class(buttonClass({ size: 'xs' }))
              .attrs({ type: 'button', 'aria-busy': `${sending}` })
              .disabled(sending || !live)
              .on('click', actions.changed(target, slot, { _tag: 'Comment', body }))
              .children('Comment'),
          ),
    )
}
