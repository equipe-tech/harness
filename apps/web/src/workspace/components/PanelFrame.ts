import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { resizer } from '#components/Resizer'
import type { ResizerActions } from '#components/Resizer'
import { styleLength } from '#components/StyleLength'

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

export const panelResizer = <M>(h: Html.H<M>, panel: WorkerPanel, actions: WorkerActions<M>) =>
  resizer(
    h,
    {
      label:
        panel.view === 'Command' ? 'Resize the commands panel' : 'Resize the environment panel',
      placement: 'panel-resizer',
      width: panel.width,
      ...panelWidthLimits,
      resizing: panel.resize !== null,
      grows: 'ArrowLeft',
    },
    resizerActions(actions),
  )

export const panelActions = <M, R>(
  h: Html.H<M>,
  { panel, pullRequest }: PanelView<M, R>,
  actions: WorkerActions<M>,
) => {
  const commands = panel.view === 'Command'
  const leads = pullRequest !== undefined && showsPullRequest(panel) && panel.maximized

  return h.div.class('worker-actions').children(
    pullRequest && pullRequestBar(h, panel, pullRequest),
    !leads &&
      h.button
        .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
        .attrs({
          type: 'button',
          'aria-label': commands ? 'Maximize the commands panel' : 'Maximize the environment panel',
          'aria-pressed': `${panel.maximized}`,
        })
        .on('click', actions.toggledMaximized)
        .children(icon(h, panel.maximized ? 'collapse' : 'expand')),
    h.button
      .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
      .attrs({
        type: 'button',
        'aria-label': commands ? 'Close the commands panel' : 'Close the environment panel',
      })
      .on('click', actions.closedPanel)
      .children(icon(h, 'close')),
  )
}
