import { pullRequestTextLimit } from '@harness/contracts/pull-request-detail'
import type { PullRequestActivity } from '@harness/contracts/pull-request-detail'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { inputClass } from '#components/Input'

import { counted, listed } from '../count-label.ts'
import { fileName } from '../file-mentions.ts'
import { githubMarkdown, githubPreview } from '../github-markdown.ts'
import { groupedActivity } from '../pull-request-activity.ts'
import type { ActivityGroup } from '../pull-request-activity.ts'
import { ReplyField } from '../pull-request-page-fields.ts'
import type { PageActions, PageView } from '../pull-request-page-view.ts'
import {
  changeOf,
  commentSlot,
  entryOpen,
  replySlot,
  resolveSlot,
  sendingChange,
} from '../pull-request-page.ts'
import type { PullRequestPage } from '../pull-request-page.ts'
import { placeLabel } from '../pull-request-verdict.ts'
import { activityAge } from '../thread-summary.ts'
import { outbound } from './ExternalLink.ts'
import { remarkBody } from './GitHubMarkdown.ts'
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

const remark = <M>(h: Html.H<M>, view: PageView, { id, author, body, at }: Remark, index: number) =>
  h.div
    .key(id)
    .class('page-remark')
    .children(
      index > 0 &&
        h.div
          .class('page-byline')
          .children(initial(h, authorOf(author)), ...authored(h, author), timeOf(h, at, view.now)),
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
) => [
  conversation.comments.map((entry, index) => remark(h, view, entry, index)),
  conversation.omitted > 0 &&
    h.p
      .class('environment-note')
      .children(`and ${counted(conversation.omitted, 'more reply', 'more replies')}`),
  failure(h, view.page, resolveSlot(conversation.id)),
  view.page.reply === conversation.id
    ? replyForm(h, view, conversation.id, actions)
    : conversationActions(h, view, conversation, actions),
]

type EntryRow<M> = {
  readonly id: string
  readonly lead: View.Input<M>
  readonly title: View.Input<M>
  readonly note?: string | undefined
  readonly aside: View.Input<M>
}

const entryRow = <M>(
  h: Html.H<M>,
  { page }: PageView,
  { id, lead, title, note, aside }: EntryRow<M>,
  { toggled }: PageActions<M>,
) => {
  const open = entryOpen(page, id)

  return h.button
    .key('toggle')
    .class('page-entry-row')
    .attrs({ type: 'button', 'aria-expanded': `${open}` })
    .on('click', toggled(id, !open))
    .children(
      lead,
      h.span
        .class('page-entry-text')
        .children(
          h.span.class('page-entry-title').children(title),
          note !== undefined && h.span.class('page-entry-note truncate').children(note),
        ),
      aside,
      icon(h, 'chevronRight'),
    )
}

const entryClass = (open: boolean) => (open ? 'page-entry page-conversation' : 'page-entry')

const authored = <M>(h: Html.H<M>, author: string | null, verb?: string) => [
  h.span.class('page-author').children(authorOf(author)),
  verb !== undefined && h.span.class('page-verb').children(verb),
]

const previewed = <M>(h: Html.H<M>, body: string, fallback: string) =>
  h.span.class('truncate').children(githubPreview(body) || fallback)

const conversationEntry = <M>(
  h: Html.H<M>,
  view: PageView,
  conversation: Conversation,
  actions: PageActions<M>,
) => {
  const { id, path, line, resolved, outdated, comments, omitted } = conversation
  const [first] = comments
  const open = entryOpen(view.page, id)
  const replies = comments.length - 1 + omitted

  const place = [
    placeLabel({ path: view.wide ? path : fileName(path), line }),
    outdated && 'Outdated',
    replies > 0 && counted(replies, 'reply', 'replies'),
  ]
    .filter(Boolean)
    .join(' · ')

  return h.li
    .key(id)
    .class(entryClass(open))
    .attr('data-resolved', resolved ? '' : undefined)
    .children(
      entryRow(
        h,
        view,
        {
          id,
          lead: resolved ? icon(h, 'circleCheck') : initial(h, authorOf(first.author)),
          title: open ? authored(h, first.author) : previewed(h, first.body, place),
          note: open ? place : `${authorOf(first.author)} · ${place}`,
          aside: resolved
            ? h.span.class('page-time').children('Resolved')
            : timeOf(h, first.at, view.now),
        },
        actions,
      ),
      ...(open ? remarks(h, view, conversation, actions) : []),
    )
}

const commentEntry = <M>(
  h: Html.H<M>,
  view: PageView,
  { id, author, body, at }: Remark,
  actions: PageActions<M>,
) => {
  const open = entryOpen(view.page, id)

  return h.li
    .key(id)
    .class(entryClass(open))
    .children(
      entryRow(
        h,
        view,
        {
          id,
          lead: initial(h, authorOf(author)),
          title: open ? authored(h, author) : previewed(h, body, 'Comment'),
          note: open ? undefined : authorOf(author),
          aside: timeOf(h, at, view.now),
        },
        actions,
      ),
      open && remarkBody(h, view.id, `pull-request-${id}`, body),
    )
}

const reviewVerbs = {
  Approved: 'approved',
  ChangesRequested: 'requested changes',
  Commented: 'reviewed',
}

const reviewEntry = <M>(
  h: Html.H<M>,
  view: PageView,
  { id, author, state, body, at }: Extract<PullRequestActivity, { _tag: 'Review' }>,
  actions: PageActions<M>,
) => {
  const preview = githubPreview(body)
  const lead = icon(h, 'thought')
  const time = timeOf(h, at, view.now)
  const summary = authored(h, author, reviewVerbs[state])

  if (githubMarkdown(body).length === 0) {
    return h.li
      .key(id)
      .class('page-entry')
      .children(h.div.class('page-entry-row').children(lead, ...summary, time))
  }

  const open = entryOpen(view.page, id)

  return h.li
    .key(id)
    .class(entryClass(open))
    .children(
      entryRow(
        h,
        view,
        {
          id,
          lead,
          title: [
            ...summary,
            !open &&
              preview !== '' &&
              h.span.class('page-entry-preview truncate').children(preview),
          ],
          aside: time,
        },
        actions,
      ),
      open && remarkBody(h, view.id, `pull-request-${id}`, body),
    )
}

type Commits = Extract<ActivityGroup, { _tag: 'Commits' }>

const commitRow = <M>(
  h: Html.H<M>,
  view: PageView,
  { id, author, headline, at }: Commits['commits'][number],
) =>
  h.div
    .key(id)
    .class('page-entry-row')
    .children(
      icon(h, 'commit'),
      h.span.class('page-entry-headline truncate').attr('title', headline).children(headline),
      h.a
        .class('page-place')
        .attrs({
          ...outbound,
          href: `${view.linked.pullRequest.url}/commits/${id}`,
          title: `Committed by ${authorOf(author)}`,
        })
        .children(id.slice(0, 7)),
      timeOf(h, at, view.now),
    )

const commitsEntry = <M>(
  h: Html.H<M>,
  view: PageView,
  { id, commits }: Commits,
  actions: PageActions<M>,
) => {
  const rows = commits.map((commit) => commitRow(h, view, commit))

  if (commits.length < 3) {
    return h.li.key(id).class('page-entry').children(rows)
  }

  const open = entryOpen(view.page, id)
  const authors = [...new Set(commits.map(({ author }) => authorOf(author)))]

  return h.li
    .key(id)
    .class('page-entry')
    .children(
      entryRow(
        h,
        view,
        {
          id,
          lead: icon(h, 'commit'),
          title: [
            h.span.children(counted(commits.length, 'commit')),
            h.span.class('page-entry-preview truncate').children(listed(authors)),
          ],
          aside: timeOf(h, commits[0]?.at ?? 0, view.now),
        },
        actions,
      ),
      open && h.div.key('commits').class('page-commits').children(rows),
    )
}

const activityEntry = <M>(
  h: Html.H<M>,
  view: PageView,
  entry: ActivityGroup,
  actions: PageActions<M>,
) => {
  switch (entry._tag) {
    case 'Conversation':
      return conversationEntry(h, view, entry, actions)
    case 'Comment':
      return commentEntry(h, view, entry, actions)
    case 'Review':
      return reviewEntry(h, view, entry, actions)
    default:
      return commitsEntry(h, view, entry, actions)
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
              .children(
                groupedActivity(detail.activity).map((entry) =>
                  activityEntry(h, view, entry, actions),
                ),
              ),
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
