import type { ThreadId } from '@harness/contracts/ids'
import { pullRequestTextLimit } from '@harness/contracts/pull-request-detail'
import type { PullRequestActivity } from '@harness/contracts/pull-request-detail'
import type { View } from 'effect/ui'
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
import { ActivityFilter, pullRequestTimeline } from '../pull-request-timeline.ts'
import type { TimelineEntry } from '../pull-request-timeline.ts'
import { placeLabel } from '../pull-request-verdict.ts'
import { activityAge } from '../thread-summary.ts'
import { choiceMenu } from './ChoiceMenu.ts'
import { outbound } from './ExternalLink.ts'
import { messageMarkdown } from './MessageMarkdown.ts'
import { authorOf, pullRequestAvatar } from './PullRequestAvatar.ts'

type Conversation = Extract<PullRequestActivity, { _tag: 'Conversation' }>

type Remark = Conversation['comments'][number]

const timeOf = <M>(h: Html.H<M>, at: number, now: number | null) =>
  now !== null &&
  h.time
    .class('page-time')
    .attr('datetime', new Date(at).toISOString())
    .children(activityAge(at, now))

export const remarkBody = <M>(h: Html.H<M>, thread: ThreadId, scope: string, text: string) =>
  h.div.class('page-markdown').children(h.lazy(messageMarkdown<M>, thread, scope, text, 0))

const byline = <M>(
  h: Html.H<M>,
  { now }: PageView,
  { author, at }: Pick<Remark, 'author' | 'at'>,
  ...action: ReadonlyArray<View.Input<M>>
) =>
  h.div
    .class('page-byline')
    .children(
      h.span.class('page-author truncate').children(authorOf(author)),
      ...action,
      timeOf(h, at, now),
    )

const reply = <M>(h: Html.H<M>, view: PageView, { id, author, body, at }: Remark) =>
  h.div
    .key(id)
    .class('page-reply')
    .children(
      byline(h, view, { author, at }, h.span.children('replied')),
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

const replies = <M>(
  h: Html.H<M>,
  view: PageView,
  conversation: Conversation,
  actions: PageActions<M>,
) => {
  const { id, comments, omitted } = conversation

  return [
    ...comments.slice(1).map((entry) => reply(h, view, entry)),
    omitted > 0 &&
      h.p
        .class('environment-note')
        .children(`and ${omitted} more ${omitted === 1 ? 'reply' : 'replies'}`),
    failure(h, view.page, resolveSlot(id)),
    view.page.reply === id
      ? replyForm(h, view, id, actions)
      : conversationActions(h, view, conversation, actions),
  ]
}

const entryRow = <M, R = never>(
  h: Html.H<M>,
  id: string,
  mark: View.Input<M>,
  ...content: ReadonlyArray<View.Input<M, R>>
) =>
  h.li
    .key(id)
    .class('page-entry')
    .children(
      h.span.class('page-entry-mark').children(mark),
      h.div.class('page-entry-content').children(...content),
    )

const placeText = <M>(h: Html.H<M>, { wide }: PageView, conversation: Conversation) => {
  const { path, line, outdated } = conversation
  const place = placeLabel({ path: wide ? path : fileName(path), line })

  return [
    h.span.class('page-place truncate').attr('title', placeLabel({ path, line })).children(place),
    outdated && h.span.class('page-outdated').children('Outdated'),
  ]
}

const conversationEntry = <M>(
  h: Html.H<M>,
  view: PageView,
  conversation: Conversation,
  actions: PageActions<M>,
) => {
  const { id, resolved, comments } = conversation
  const [first] = comments
  const place = placeText(h, view, conversation)
  const body = remarkBody(h, view.id, `pull-request-${first.id}`, first.body)

  if (!resolved) {
    return entryRow(
      h,
      id,
      pullRequestAvatar(h, view.detail?.avatars, authorOf(first.author)),
      h.div
        .class('page-conversation')
        .children(
          byline(h, view, first, h.span.children('on'), ...place),
          body,
          ...replies(h, view, conversation, actions),
        ),
    )
  }

  return entryRow(
    h,
    id,
    h.span.class('page-tone').children(icon(h, 'circleCheck')),
    h.details
      .class('page-resolved')
      .children(
        h.summary.children(
          byline(h, view, first, h.span.children('on'), ...place, h.span.children('· resolved')),
        ),
        h.div.class('page-conversation').children(body, ...replies(h, view, conversation, actions)),
      ),
  )
}

const reviewVerbs = {
  Approved: { text: 'approved', tone: 'Ready' },
  ChangesRequested: { text: 'requested changes', tone: 'Waiting' },
  Commented: { text: 'reviewed', tone: undefined },
}

const spokenEntry = <M>(
  h: Html.H<M>,
  view: PageView,
  entry: Extract<PullRequestActivity, { _tag: 'Comment' | 'Review' }>,
) => {
  const { id, author, body } = entry

  const verb =
    entry._tag === 'Review' ? reviewVerbs[entry.state] : { text: 'commented', tone: undefined }

  return entryRow(
    h,
    id,
    pullRequestAvatar(h, view.detail?.avatars, authorOf(author)),
    byline(
      h,
      view,
      entry,
      h.span.class('page-verb').attr('data-tone', verb.tone).children(verb.text),
    ),
    body.trim() !== '' && remarkBody(h, view.id, `pull-request-${id}`, body),
  )
}

const commitEntry = <M>(
  h: Html.H<M>,
  view: PageView,
  { id, author, headline, at }: Extract<PullRequestActivity, { _tag: 'Commit' }>,
) =>
  entryRow(
    h,
    id,
    h.span.class('page-tone').children(icon(h, 'commit')),
    byline(
      h,
      view,
      { author, at },
      h.span.children('committed'),
      h.a
        .class('page-place')
        .attrs({ ...outbound, href: `${view.linked.pullRequest.url}/commits/${id}` })
        .children(id.slice(0, 7)),
    ),
    h.p.class('page-headline').children(headline),
  )

const milestoneLooks = {
  Opened: { icon: 'pullRequest', tone: 'Ready', text: 'opened this pull request' },
  Merged: { icon: 'pullRequestMerged', tone: 'Merged', text: 'merged this pull request' },
  Closed: { icon: 'pullRequestClosed', tone: 'Failed', text: 'closed this pull request' },
} as const

const activityEntry = <M>(
  h: Html.H<M>,
  view: PageView,
  entry: TimelineEntry,
  actions: PageActions<M>,
) => {
  switch (entry._tag) {
    case 'Conversation':
      return conversationEntry(h, view, entry, actions)
    case 'Comment':
    case 'Review':
      return spokenEntry(h, view, entry)
    case 'Commit':
      return commitEntry(h, view, entry)
    default: {
      const look = milestoneLooks[entry._tag]

      return entryRow(
        h,
        entry.id,
        h.span.class('page-tone').attr('data-tone', look.tone).children(icon(h, look.icon)),
        byline(h, view, entry, h.span.children(look.text)),
      )
    }
  }
}

const filterLabels = {
  All: 'All activity',
  Conversation: 'Conversation',
  Unresolved: 'Unresolved',
  Commits: 'Commits',
}

const filterIcons = {
  All: 'history',
  Conversation: 'thought',
  Unresolved: 'alert',
  Commits: 'commit',
} as const

const filterMenu = <M>(h: Html.H<M>, { page }: PageView, actions: PageActions<M>) =>
  choiceMenu(h, {
    key: 'activity-filter',
    open: page.popover === 'Activity',
    label: `Filter activity: ${filterLabels[page.activity]}`,
    look: `page-filter ${buttonClass({ variant: 'ghost', size: 'xs' })}`,
    content: [icon(h, 'list'), filterLabels[page.activity]],
    choices: ActivityFilter.literals.map((filter) => ({
      value: filter,
      label: filterLabels[filter],
      icon: filterIcons[filter],
      message: actions.filtered(filter),
    })),
    changed: (open) => actions.popover(open ? 'Activity' : null),
  })

export const pullRequestActivity = <M>(h: Html.H<M>, view: PageView, actions: PageActions<M>) => {
  const { detail, page } = view

  if (detail === null) {
    return undefined
  }

  const { shown, hidden } = pullRequestTimeline(detail, {
    filter: page.activity,
    older: page.older,
  })

  return h.section
    .key('activity')
    .class('page-section')
    .attr('aria-label', 'Activity')
    .children(
      h.div
        .class('page-section-heading')
        .children(
          h.h3.children('Activity'),
          detail.openConversations > 0 &&
            h.span.class('page-tally').children(`${detail.openConversations} unresolved`),
          filterMenu(h, view, actions),
        ),
      detail.omitted &&
        h.a
          .class('page-older environment-note')
          .attrs({ ...outbound, href: view.linked.pullRequest.url })
          .children('Older activity is on GitHub'),
      hidden > 0 &&
        h.button
          .class(`page-more ${buttonClass({ variant: 'ghost', size: 'xs' })}`)
          .attr('type', 'button')
          .on('click', actions.shownOlder)
          .children(`Show ${hidden} older`),
      shown.length === 0
        ? h.p.class('environment-note').children('No activity yet')
        : h.ol
            .class('page-activity')
            .children(shown.map((entry) => activityEntry(h, view, entry, actions))),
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
