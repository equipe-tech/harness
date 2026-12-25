import type { PullRequest } from '@harness/contracts/pull-request'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { gitHubMark, icon } from '#components/Icon'

import { PullsTab } from '../pull-request-page-fields.ts'
import type { PullRequestView, WorkerPanel } from '../worker-panel.ts'
import { showsPullRequest } from '../worker-panel.ts'
import { outbound } from './ExternalLink.ts'
import { pullRequestState } from './PullRequestMark.ts'

export type PullRequestTabs<M, R = never> = {
  readonly count: number
  readonly number: number | undefined
  readonly state: PullRequest['state'] | undefined
  readonly changes: { readonly additions: number; readonly deletions: number } | null
  readonly opened: (view: typeof PullRequestView.Type) => M
  readonly bar:
    | {
        readonly url: string | undefined
        readonly stack: View.Content<M, R> | undefined
        readonly refresh: M | undefined
        readonly controls: View.Content<M, R> | false
      }
    | undefined
  readonly body: () => View.Input<M, R>
}

export const panelTab = <M>(h: Html.H<M>, pressed: boolean, open: M) =>
  h.button
    .class('worker-tab-select')
    .attrs({ type: 'button', 'aria-pressed': `${pressed}` })
    .on('click', open)

const pullsLabel = <M, R>(h: Html.H<M>, { count, state }: PullRequestTabs<M, R>) =>
  count > 1
    ? [icon(h, 'pullRequest'), 'Pulls', h.span.class('pull-request-count').children(String(count))]
    : [state === undefined ? icon(h, 'pullRequest') : pullRequestState(h, state), 'Pulls']

const changedLines = <M, R>(h: Html.H<M>, { changes }: PullRequestTabs<M, R>) =>
  changes !== null && [
    changes.additions > 0 && h.span.class('diff-added').children(`+${changes.additions}`),
    changes.deletions > 0 && h.span.class('diff-removed').children(`−${changes.deletions}`),
  ]

export const pullRequestTabList = <M, R>(
  h: Html.H<M>,
  { view }: WorkerPanel,
  tabs: PullRequestTabs<M, R>,
) => {
  const { count, number, opened } = tabs

  return [
    h.div
      .key('pull-request')
      .class('worker-tab pull-request-tab')
      .children(
        panelTab(h, view === 'Pulls' || view === 'PullRequest', opened('Pulls'))
          .ref(PullsTab)
          .attr('aria-label', count > 1 ? `Pulls, ${count}` : undefined)
          .children(pullsLabel(h, tabs)),
      ),
    h.div
      .key('changes')
      .class('worker-tab pull-request-tab')
      .children(
        panelTab(h, view === 'Changes', opened('Changes'))
          .attr('title', number === undefined ? undefined : `Changes in #${number}`)
          .children('Changes', changedLines(h, tabs)),
      ),
  ]
}

export const pullRequestBar = <M, R>(
  h: Html.H<M>,
  panel: WorkerPanel,
  { bar }: PullRequestTabs<M, R>,
): View.Input<M, R> => {
  if (bar === undefined || !showsPullRequest(panel)) {
    return undefined
  }

  const { url, stack, refresh, controls } = bar

  const refreshButton = h.button
    .key('refresh')
    .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
    .attrs({ type: 'button', 'aria-label': 'Refresh', title: 'Refresh' })
    .disabled(refresh === undefined)

  return [
    stack,
    (refresh === undefined ? refreshButton : refreshButton.on('click', refresh)).children(
      icon(h, 'retry'),
    ),
    url !== undefined &&
      h.a
        .key('github')
        .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
        .attrs({
          ...outbound,
          href: url,
          'aria-label': 'Open on GitHub',
          title: 'Open on GitHub',
        })
        .children(gitHubMark(h)),
    controls,
  ]
}

export const backToChat = <M>(h: Html.H<M>, back: M) =>
  h.button
    .key('back')
    .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
    .attrs({ type: 'button', 'aria-label': 'Back to the chat', title: 'Back to the chat' })
    .on('click', back)
    .children(icon(h, 'chevronLeft'))
