import type { PullRequest } from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { stateIcons, stateNames } from '../pull-request-label.ts'
import { actionFailure } from '../pull-request-page-view.ts'
import type { PageActions, PageView } from '../pull-request-page-view.ts'
import { age } from '../pull-request-verdict.ts'
import { ClippedContent } from './ClippedContent.ts'
import { outbound } from './ExternalLink.ts'
import { remarkBody } from './GitHubMarkdown.ts'
import { commentForm, pullRequestActivity } from './PullRequestActivity.ts'
import { verdictControls } from './PullRequestControls.ts'
import { initial, pullRequestFacts } from './PullRequestFacts.ts'
import { pullRequestTitle } from './PullRequestMark.ts'

const stateChip = <M>(h: Html.H<M>, { state }: PullRequest) =>
  h.span
    .class('page-state')
    .attr('data-state', state)
    .children(icon(h, stateIcons[state]), stateNames[state])

const heading = <M>(
  h: Html.H<M>,
  { linked, detail, now, listed }: PageView,
  { openedList }: PageActions<M>,
) => {
  const { pullRequest } = linked
  const { name, number, title, url, branch, base } = pullRequest
  const author = detail === null ? undefined : (detail.author ?? 'ghost')

  return h.header.class('page-heading').children(
    h.div.class('page-identity').children(
      listed &&
        h.button
          .class(`page-back ${buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })}`)
          .attrs({ type: 'button', 'aria-label': 'All pull requests', title: 'All pull requests' })
          .on('click', openedList)
          .children(icon(h, 'chevronLeft')),
      stateChip(h, pullRequest),
      h.a
        .class('page-place truncate')
        .attrs({ ...outbound, href: url })
        .children(`${name} #${number}`),
    ),
    h.h2.children(pullRequestTitle(h, title)),
    h.div
      .class('page-meta')
      .children(
        author !== undefined && [initial(h, author), h.span.class('page-author').children(author)],
        detail !== null && now !== null && h.span.children(`· ${age(detail.createdAt, now)} ·`),
        h.span.class('page-branch truncate').attr('title', branch).children(branch),
        icon(h, 'arrowRight'),
        h.span.class('page-branch truncate').attr('title', base).children(base),
      ),
  )
}

const verdictText = <M>(h: Html.H<M>, { verdict }: PageView) =>
  h.div
    .class('page-verdict')
    .attr('data-tone', verdict.tone)
    .children(
      verdict.title !== null && h.strong.children(verdict.title),
      verdict.note !== '' && h.span.class('page-verdict-note').children(verdict.note),
    )

const status = <M>(h: Html.H<M>, view: PageView) => {
  const failed = actionFailure(view)

  return [
    failed !== undefined &&
      h.p.key('failed').class('environment-alert').attr('role', 'alert').children(failed),
    h.p
      .key('notice')
      .class('environment-note')
      .attr('role', 'status')
      .children(view.notice ?? ''),
  ]
}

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
    .children(
      h.div
        .class('page-scroll')
        .children(
          h.div
            .class('page-main')
            .children(
              heading(h, view, actions),
              view.wide && verdictText(h, view),
              view.wide && status(h, view),
              !view.wide && pullRequestFacts(h, view, actions),
              loading(h, view, actions),
              description(h, view),
              pullRequestActivity(h, view, actions),
              view.detail !== null && commentForm(h, view, actions),
            ),
          view.wide && pullRequestFacts(h, view, actions),
        ),
      !view.wide &&
        h.footer
          .class('page-footer')
          .children(
            status(h, view),
            h.div
              .class('page-footer-row')
              .children(verdictText(h, view), verdictControls(h, view, actions)),
          ),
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
        .class('page-verdict')
        .attr('data-tone', 'Quiet')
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
