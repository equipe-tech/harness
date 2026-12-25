import { pullRequestTextLimit } from '@harness/contracts/pull-request-detail'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { inputClass } from '#components/Input'

import { counted, listed } from '../count-label.ts'
import type { ActivityGroup } from '../pull-request-activity.ts'
import type { PageActions, PageView } from '../pull-request-page-view.ts'
import { ActivityFilter, commentSlot, entryOpen, sendingChange } from '../pull-request-page.ts'
import { entryIds, pullRequestTimeline } from '../pull-request-timeline.ts'
import type { Milestone, TimelineEntry } from '../pull-request-timeline.ts'
import { choiceMenu } from './ChoiceMenu.ts'
import { outbound } from './ExternalLink.ts'
import { remarkBody } from './GitHubMarkdown.ts'
import { authorOf } from './PullRequestAvatar.ts'
import { conversationEntry } from './PullRequestConversation.ts'
import {
  authored,
  avatarOf,
  entryClass,
  entryRow,
  failure,
  previewed,
  timeOf,
} from './PullRequestEntry.ts'
import type { Verb } from './PullRequestEntry.ts'

const commentEntry = <M>(
  h: Html.H<M>,
  view: PageView,
  { id, author, body, at, preview }: Extract<ActivityGroup, { _tag: 'Comment' }>,
  actions: PageActions<M>,
) => {
  const open = entryOpen(view.page, [id])

  return h.li
    .key(id)
    .class(entryClass(open))
    .children(
      entryRow(h, {
        open,
        toggled: actions.toggled([id], !open),
        lead: avatarOf(h, view, author),
        title: open ? authored(h, author) : previewed(h, preview, 'Comment'),
        note: open ? undefined : authorOf(author),
        aside: timeOf(h, at, view.now),
      }),
      open && remarkBody(h, view.id, `pull-request-${id}`, body),
    )
}

const reviewVerbs: Record<Extract<ActivityGroup, { _tag: 'Review' }>['state'], Verb> = {
  Approved: { text: 'approved', tone: 'Ready' },
  ChangesRequested: { text: 'requested changes', tone: 'Waiting' },
  Commented: { text: 'reviewed' },
}

const reviewEntry = <M>(
  h: Html.H<M>,
  view: PageView,
  { id, author, state, body, at, preview, blank }: Extract<ActivityGroup, { _tag: 'Review' }>,
  actions: PageActions<M>,
) => {
  const lead = avatarOf(h, view, author)
  const time = timeOf(h, at, view.now)
  const summary = authored(h, author, reviewVerbs[state])

  if (blank) {
    return h.li
      .key(id)
      .class('page-entry')
      .children(h.div.class('page-entry-row').children(lead, ...summary, time))
  }

  const open = entryOpen(view.page, [id])

  return h.li
    .key(id)
    .class(entryClass(open))
    .children(
      entryRow(h, {
        open,
        toggled: actions.toggled([id], !open),
        lead,
        title: [
          ...summary,
          !open && preview !== '' && h.span.class('page-entry-preview truncate').children(preview),
        ],
        aside: time,
      }),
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

const commitsEntry = <M>(h: Html.H<M>, view: PageView, entry: Commits, actions: PageActions<M>) => {
  const { id, commits } = entry
  const rows = commits.toReversed().map((commit) => commitRow(h, view, commit))

  if (commits.length < 3) {
    return h.li.key(id).class('page-entry').children(rows)
  }

  const ids = entryIds(entry)
  const open = entryOpen(view.page, ids)
  const authors = [...new Set(commits.map(({ author }) => authorOf(author)))]

  return h.li
    .key(id)
    .class('page-entry')
    .children(
      entryRow(h, {
        open,
        toggled: actions.toggled(ids, !open),
        lead: icon(h, 'commit'),
        title: [
          h.span.children(counted(commits.length, 'commit')),
          h.span.class('page-entry-preview truncate').children(listed(authors)),
        ],
        aside: timeOf(h, commits[0]?.at ?? 0, view.now),
      }),
      open && h.div.key('commits').class('page-commits').children(rows),
    )
}

const milestoneLooks = {
  Opened: { icon: 'pullRequest', tone: 'Ready', text: 'opened this pull request' },
  Merged: { icon: 'pullRequestMerged', tone: 'Merged', text: 'merged this pull request' },
  Closed: { icon: 'pullRequestClosed', tone: 'Failed', text: 'closed this pull request' },
} as const

const milestoneEntry = <M>(
  h: Html.H<M>,
  { now }: PageView,
  { _tag, id, author, at }: Milestone,
) => {
  const look = milestoneLooks[_tag]

  return h.li
    .key(id)
    .class('page-entry')
    .children(
      h.div
        .class('page-entry-row')
        .children(
          h.span.class('page-tone').attr('data-tone', look.tone).children(icon(h, look.icon)),
          ...authored(h, author, { text: look.text }),
          timeOf(h, at, now),
        ),
    )
}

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
      return commentEntry(h, view, entry, actions)
    case 'Review':
      return reviewEntry(h, view, entry, actions)
    case 'Commits':
      return commitsEntry(h, view, entry, actions)
    default:
      return milestoneEntry(h, view, entry)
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

  const { shown, older } = pullRequestTimeline(detail, page)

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
      older > 0 &&
        h.button
          .key('older')
          .class(`page-more ${buttonClass({ variant: 'ghost', size: 'xs' })}`)
          .attrs({ type: 'button', 'aria-expanded': `${page.older}` })
          .on('click', actions.toggledOlder(!page.older))
          .children(page.older ? 'Show fewer' : `Show ${older} older`),
      shown.length === 0
        ? h.p.class('environment-note').children('No activity yet')
        : h.ol
            .class('page-activity')
            .children(
              shown.map((entry) =>
                activityEntry(h, view, entry, actions).on(
                  'focusin',
                  actions.focused(entryIds(entry)[0] ?? null),
                ),
              ),
            ),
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
