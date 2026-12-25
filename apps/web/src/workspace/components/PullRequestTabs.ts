import type { PullRequest } from '@harness/contracts/pull-request'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { gitHubMark, icon } from '#components/Icon'

import type { PullRequestView, WorkerPanel } from '../worker-panel.ts'
import { showsPullRequest } from '../worker-panel.ts'
import { outbound } from './ExternalLink.ts'
import { pullRequestState } from './PullRequestMark.ts'

export type PullRequestTabs<M, R = never> = {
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

export const pullRequestTabList = <M, R>(
  h: Html.H<M>,
  { view }: WorkerPanel,
  { number, state, changes, opened }: PullRequestTabs<M, R>,
) => [
  h.div
    .key('pull-request')
    .class('worker-tab pull-request-tab')
    .children(
      panelTab(h, view === 'PullRequest', opened('PullRequest')).children(
        state === undefined ? icon(h, 'pullRequest') : pullRequestState(h, state),
        number === undefined ? 'Pull request' : `#${number}`,
      ),
    ),
  h.div
    .key('changes')
    .class('worker-tab pull-request-tab')
    .children(
      panelTab(h, view === 'Changes', opened('Changes')).children(
        'Changes',
        changes !== null &&
          changes.additions > 0 &&
          h.span.class('diff-added').children(`+${changes.additions}`),
        changes !== null &&
          changes.deletions > 0 &&
          h.span.class('diff-removed').children(`−${changes.deletions}`),
      ),
    ),
]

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
