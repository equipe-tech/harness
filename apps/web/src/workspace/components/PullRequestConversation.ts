import { pullRequestTextLimit } from '@harness/contracts/pull-request-detail'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { inputClass } from '#components/Input'

import { counted } from '../count-label.ts'
import { fileName } from '../file-mentions.ts'
import type { ActivityGroup } from '../pull-request-activity.ts'
import { ReplyField } from '../pull-request-page-fields.ts'
import type { PageActions, PageView } from '../pull-request-page-view.ts'
import { entryOpen, replySlot, resolveSlot, sendingChange } from '../pull-request-page.ts'
import { placeLabel } from '../pull-request-verdict.ts'
import { remarkBody } from './GitHubMarkdown.ts'
import { authorOf } from './PullRequestAvatar.ts'
import {
  authored,
  avatarOf,
  entryClass,
  entryRow,
  failure,
  previewed,
  timeOf,
} from './PullRequestEntry.ts'

type Conversation = Extract<ActivityGroup, { _tag: 'Conversation' }>

type Remark = Conversation['comments'][number]

const remark = <M>(h: Html.H<M>, view: PageView, { id, author, body, at }: Remark, index: number) =>
  h.div
    .key(id)
    .class('page-remark')
    .children(
      index > 0 &&
        h.div
          .class('page-byline')
          .children(avatarOf(h, view, author), ...authored(h, author), timeOf(h, at, view.now)),
      remarkBody(h, view.id, `pull-request-${id}`, body),
    )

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

export const conversationEntry = <M>(
  h: Html.H<M>,
  view: PageView,
  conversation: Conversation,
  actions: PageActions<M>,
) => {
  const { id, path, line, resolved, outdated, comments, omitted, preview } = conversation
  const [first] = comments
  const open = entryOpen(view.page, [id])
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
      entryRow(h, {
        open,
        toggled: actions.toggled([id], !open),
        lead: resolved ? icon(h, 'circleCheck') : avatarOf(h, view, first.author),
        title: open ? authored(h, first.author) : previewed(h, preview, place),
        note: open ? place : `${authorOf(first.author)} · ${place}`,
        aside: resolved
          ? h.span.class('page-time').children('Resolved')
          : timeOf(h, first.at, view.now),
      }),
      ...(open ? remarks(h, view, conversation, actions) : []),
    )
}
