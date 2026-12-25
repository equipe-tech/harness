import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import type { IconName } from '#components/Icon'

import type { LifecycleAction } from './lifecycle-actions.ts'

export const choices = {
  Complete: { label: 'Complete', icon: 'circleCheck' },
  CompleteNext: { label: 'Complete and open next', icon: 'chevronRight' },
  Reopen: { label: 'Reopen', icon: 'retry' },
  Snooze: { label: 'Snooze', icon: 'history' },
  Wake: { label: 'Wake', icon: 'play' },
  Never: { label: 'Never auto-complete', icon: 'remove' },
  Inherit: { label: 'Use project settings', icon: 'sliders' },
} satisfies Record<LifecycleAction, { label: string; icon: IconName }>

const canSnooze = (row: ThreadSummary) =>
  row.lifecycle?.state !== 'Completed' && row.status !== 'Waiting'

const canComplete = (row: ThreadSummary) =>
  canSnooze(row) && row.status !== 'Running' && !(row.alert?.kind === 'Failed' && row.alert.paused)

export const lifecycleChoices = (rows: ReadonlyArray<ThreadSummary>, single: boolean) => {
  const actions: Array<LifecycleAction> = []

  if (rows.some(canComplete)) {
    actions.push('Complete')

    if (single) {
      actions.push('CompleteNext')
    }
  }

  if (rows.some((row) => row.lifecycle?.state === 'Completed')) {
    actions.push('Reopen')
  }

  if (rows.some((row) => row.lifecycle?.state === 'Snoozed')) {
    actions.push('Wake')
  }

  if (rows.some(canSnooze)) {
    actions.push('Snooze')
  }

  if (rows.some((row) => !row.lifecycle?.never)) {
    actions.push('Never')
  }

  if (rows.some((row) => row.lifecycle?.never)) {
    actions.push('Inherit')
  }

  return actions.map((value) => ({
    value,
    ...choices[value],
    ...(value === 'Snooze' && { label: 'Snooze…' }),
  }))
}
