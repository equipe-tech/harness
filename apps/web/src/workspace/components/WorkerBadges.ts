import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'
import { threadStatus } from '#components/ThreadStatus'

import { counted } from '../count-label.ts'
import type { WorkerActions } from './Workers.ts'

const activeStatuses = ['Running', 'Waiting'] as const

export const activeGroups = (workers: ReadonlyArray<ThreadSummary>) =>
  activeStatuses.flatMap((status) => {
    const members = workers.filter((worker) => worker.status === status)

    return members.length === 0 ? [] : [{ status, members }]
  })

export const workerBadge = <M>(
  h: Html.H<M>,
  workers: ReadonlyArray<ThreadSummary>,
  actions: WorkerActions<M>,
) => {
  const shown = activeGroups(workers).map(({ status, members }) => ({
    status,
    label: `${members.length} ${status.toLowerCase()}`,
  }))

  return h.button
    .class('worker-badge')
    .attrs({
      type: 'button',
      'aria-label': `Workers: ${shown.map(({ label }) => label).join(', ')}`,
      'aria-expanded': 'false',
    })
    .on('click', actions.toggledTray)
    .children(
      shown.map(({ status, label }) =>
        h.span.key(status).class('worker-count').children(threadStatus(h, status), label),
      ),
      icon(h, 'chevronUp'),
    )
}

export const commandBadge = <M>(h: Html.H<M>, count: number, actions: WorkerActions<M>) =>
  h.button
    .class('worker-badge command-badge')
    .attrs({
      type: 'button',
      'aria-label': 'Background commands',
      'aria-description': `${count} active`,
      'aria-expanded': 'false',
    })
    .on('click', actions.toggledCommands)
    .children(
      h.span.class('worker-count').children(icon(h, 'terminal'), counted(count, 'command')),
      icon(h, 'chevronUp'),
    )

export const PanelOpener = Html.ref('PanelOpener', 'button')

export const workersOpener = <M>(h: Html.H<M>, actions: WorkerActions<M>) =>
  h.button
    .class(`toggle-workers ${buttonClass({ variant: 'ghost', iconOnly: true })}`)
    .attrs({
      type: 'button',
      'aria-label': 'Open the environment panel',
      ...describedHint('Environment'),
    })
    .ref(PanelOpener)
    .on('click', actions.openedOverview)
    .children(icon(h, 'panelRight'))
