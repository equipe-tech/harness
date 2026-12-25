import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import type { IconName } from '#components/Icon'

import { lifecycleBlock } from './lifecycle-actions.ts'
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

const menuOrder: ReadonlyArray<LifecycleAction> = [
  'Complete',
  'CompleteNext',
  'Reopen',
  'Wake',
  'Snooze',
  'Never',
  'Inherit',
]

export const lifecycleChoices = (rows: ReadonlyArray<ThreadSummary>, single: boolean) =>
  menuOrder.flatMap((value) =>
    (single || value !== 'CompleteNext') && rows.some((row) => lifecycleBlock[value](row) === null)
      ? [{ value, ...choices[value], ...(value === 'Snooze' && { label: 'Snooze…' }) }]
      : [],
  )
