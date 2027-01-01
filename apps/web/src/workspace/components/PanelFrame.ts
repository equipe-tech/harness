import type { Scope } from 'effect'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { resizer } from '#components/Resizer'
import type { ResizerActions } from '#components/Resizer'
import { styleLength } from '#components/StyleLength'

import { outdatedMark } from '../environments.ts'
import { panelWidthLimits, showsPullRequest } from '../worker-panel.ts'
import type { WorkerPanel } from '../worker-panel.ts'
import { pullRequestBar } from './PullRequestTabs.ts'
import type { PanelView, WorkerActions } from './Workers.ts'

export const PanelWidth = styleLength('PanelWidth', '--worker-panel')

const resizerActions = <M>(actions: WorkerActions<M>): ResizerActions<M> => ({
  started: actions.startedResize,
  moved: actions.movedResize,
  cancelled: actions.cancelledResize,
  nudged: actions.nudgedWidth,
})

const panelName = ({ view }: WorkerPanel) =>
  view === 'Room' ? 'room' : view === 'Command' ? 'commands' : 'environment'

const panelResizer = <M>(h: Html.H<M>, panel: WorkerPanel, actions: WorkerActions<M>) =>
  resizer(
    h,
    {
      label: `Resize the ${panelName(panel)} panel`,
      placement: 'panel-resizer',
      width: panel.width,
      ...panelWidthLimits,
      resizing: panel.resize !== null,
      grows: 'ArrowLeft',
    },
    resizerActions(actions),
  )

const panelActions = <M, R>(
  h: Html.H<M>,
  { panel, pullRequest }: Pick<PanelView<M, R>, 'panel' | 'pullRequest'>,
  actions: WorkerActions<M>,
) => {
  const name = panelName(panel)
  const leads = pullRequest !== undefined && showsPullRequest(panel) && panel.maximized

  return h.div.class('worker-actions').children(
    pullRequest && pullRequestBar(h, panel, pullRequest),
    !leads &&
      h.button
        .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
        .attrs({
          type: 'button',
          'aria-label': `Maximize the ${name} panel`,
          'aria-pressed': `${panel.maximized}`,
        })
        .on('click', actions.toggledMaximized)
        .children(icon(h, panel.maximized ? 'collapse' : 'expand')),
    h.button
      .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
      .attrs({
        type: 'button',
        'aria-label': `Close the ${name} panel`,
      })
      .on('click', actions.closedPanel)
      .children(icon(h, 'close')),
  )
}

export const panelFrame = <M, R, B extends View.Input<M, unknown>>(
  h: Html.H<M>,
  view: Pick<PanelView<M, R>, 'panel' | 'pullRequest' | 'outdated' | 'notice'>,
  actions: WorkerActions<M>,
  label: string,
  tabs: View.Input<M, R | Scope.Scope>,
  body: B,
  options?: { readonly focused?: M | undefined; readonly header?: View.Input<M, R> },
) => {
  const { panel, outdated, notice } = view
  const { focused, header } = options ?? {}

  const aside = h.aside
    .class('worker-panel')
    .attrs({ 'aria-label': label, 'data-outdated': outdatedMark(outdated) })

  return h.div
    .class('worker-dock')
    .onMount(PanelWidth({ width: panel.width }))
    .children(
      !panel.maximized && panelResizer(h, panel, actions),
      (focused === undefined
        ? aside
        : aside.on('focusin', focused).on('pointerdown', focused)
      ).children(
        h.header.class('worker-tabs').children(tabs, panelActions(h, view, actions)),
        notice,
        header,
        body,
      ),
    )
}
