import type { PullRequest } from '@harness/contracts/pull-request'
import { pullRequestStatus } from '@harness/contracts/pull-request-status'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { gitHubMark, icon } from '#components/Icon'

import { stateMark } from '../pull-request-label.ts'
import type { PageActions, PageView } from '../pull-request-page-view.ts'
import { age } from '../pull-request-verdict.ts'
import { ClippedContent } from './ClippedContent.ts'
import { outbound } from './ExternalLink.ts'
import { remarkBody } from './GitHubMarkdown.ts'
import { commentForm, pullRequestActivity } from './PullRequestActivity.ts'
import { authorOf, pullRequestAvatar } from './PullRequestAvatar.ts'
import { branchBlock } from './PullRequestBranch.ts'
import { checksBlock } from './PullRequestChecks.ts'
import { pullRequestTitle } from './PullRequestMark.ts'
import { mergePanel } from './PullRequestMerge.ts'
import { reviewsBlock } from './PullRequestReviews.ts'

const stateChip = <M>(h: Html.H<M>, pullRequest: PullRequest) => {
  const { icon: name, tone, text } = stateMark(pullRequest.state, pullRequestStatus(pullRequest))

  return h.span.class('page-state').attr('data-tone', tone).children(icon(h, name), text)
}

const branchName = <M>(h: Html.H<M>, name: string) =>
  h.span.class('page-branch truncate').attr('title', name).children(name)

const heading = <M>(h: Html.H<M>, view: PageView, actions: PageActions<M>) => {
  const { linked, detail, now, listed } = view
  const { pullRequest } = linked
  const { name, number, title, url, branch, base, additions, deletions } = pullRequest

  return h.header.class('page-heading').children(
    h.div.class('page-identity').children(
      listed &&
        h.button
          .class(`page-back ${buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })}`)
          .attrs({ type: 'button', 'aria-label': 'All pull requests', title: 'All pull requests' })
          .on('click', actions.openedList)
          .children(icon(h, 'chevronLeft')),
      stateChip(h, pullRequest),
      h.span.class('page-place truncate').children(`${name} #${number}`),
      h.button
        .class('page-diffstat')
        .attrs({ type: 'button', 'aria-label': 'View changes', title: 'View changes' })
        .on('click', actions.openedChanges)
        .children(
          h.span.class('diff-added').children(`+${additions}`),
          h.span.class('diff-removed').children(`−${deletions}`),
        ),
      h.div.class('page-links').children(
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
          .attrs({ type: 'button', 'aria-label': 'Copy link', title: 'Copy link' })
          .on('click', actions.base.copiedLink(url))
          .children(icon(h, 'copy')),
        h.a
          .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
          .attrs({
            ...outbound,
            href: url,
            'aria-label': 'Open on GitHub',
            title: 'Open on GitHub',
          })
          .children(gitHubMark(h)),
      ),
    ),
    h.h2.children(pullRequestTitle(h, title)),
    h.div
      .class('page-meta')
      .children(
        detail !== null && [
          pullRequestAvatar(h, detail.avatars, authorOf(detail.author)),
          h.span.class('page-author truncate').children(authorOf(detail.author)),
          now !== null &&
            h.span.class('page-opened').children(`opened ${age(detail.createdAt, now)}`),
        ],
        h.span
          .class('page-route')
          .children(
            h.span.children('from'),
            branchName(h, branch),
            h.span.children('into'),
            branchName(h, base),
          ),
      ),
  )
}

const blocks = <M>(h: Html.H<M>, view: PageView, actions: PageActions<M>) =>
  h.div
    .key('blocks')
    .class('page-blocks')
    .children(
      checksBlock(h, view, actions),
      reviewsBlock(h, view, actions),
      branchBlock(h, view, actions),
    )

const description = <M>(h: Html.H<M>, { detail, id, key }: PageView) =>
  detail !== null &&
  detail.body.trim() !== '' &&
  h.section
    .key('description')
    .class('page-section')
    .attr('aria-label', 'Description')
    .children(
      ClippedContent(h, {
        key: `description-${key}`,
        props: {},
        slots: { content: remarkBody(h, id, `pull-request-body-${key}`, detail.body) },
      }),
    )

const loading = <M>(h: Html.H<M>, view: PageView, actions: PageActions<M>) => {
  if (view.detail !== null) {
    return undefined
  }

  return view.detailFailed
    ? h.p
        .key('detail')
        .class('environment-alert')
        .attr('role', 'alert')
        .children(
          'Could not load the pull request.',
          h.button
            .class(buttonClass({ variant: 'ghost', size: 'xs' }))
            .attr('type', 'button')
            .on('click', actions.refreshed)
            .children('Retry'),
        )
    : h.p.key('detail').class('environment-note').children('Loading the pull request…')
}

export const pullRequestPage = <M>(h: Html.H<M>, view: PageView, actions: PageActions<M>) =>
  h.div
    .key(view.key)
    .class('pull-request-page')
    .on('focusin', actions.focused(null))
    .children(
      h.div.class('page-scroll').children(
        h.div
          .class('page-main')
          .children(
            heading(h, view, actions),
            !view.wide && blocks(h, view, actions),
            loading(h, view, actions),
            description(h, view),
            pullRequestActivity(h, view, actions),
            view.detail !== null && commentForm(h, view, actions),
          ),
        view.wide &&
          h.aside
            .class('page-rail')
            .attr('aria-label', 'Pull request status')
            .children(mergePanel(h, view, actions), blocks(h, view, actions)),
      ),
      !view.wide && h.footer.class('page-footer').children(mergePanel(h, view, actions)),
    )

export const missingPullRequest = <M>(
  h: Html.H<M>,
  {
    title,
    note,
    asking,
    asked,
  }: {
    readonly title: string
    readonly note: string
    readonly asking: boolean
    readonly asked: M | undefined
  },
) =>
  h.div
    .key('missing')
    .class('page-missing')
    .children(
      h.div
        .class('page-verdict-text')
        .children(
          h.strong.children(title),
          note !== '' && h.span.class('page-verdict-note').children(note),
        ),
      asked !== undefined &&
        h.button
          .class(buttonClass({}))
          .attrs({ type: 'button', 'aria-busy': `${asking}` })
          .disabled(asking)
          .on('click', asked)
          .children('Ask agent to open one'),
    )
