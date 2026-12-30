import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import type { IconName } from '#components/Icon'

import { counted } from './count-label.ts'
import { lifecycleBlock } from './lifecycle-actions.ts'
import type { LifecycleAction, LifecycleBatch } from './lifecycle-actions.ts'

export const choices = {
  Complete: { label: 'Complete', icon: 'circleCheck' },
  CompleteNext: { label: 'Complete and open next', icon: 'chevronRight' },
  Reopen: { label: 'Reopen', icon: 'retry' },
  Snooze: { label: 'Snooze', icon: 'history' },
  Wake: { label: 'Wake', icon: 'play' },
  Never: { label: 'Never auto-complete', icon: 'remove' },
  Inherit: { label: 'Allow auto-complete', icon: 'sliders' },
} satisfies Record<LifecycleAction, { label: string; icon: IconName }>

type Wording = {
  readonly pending: string
  readonly done: string
  readonly refused: string
  readonly notice: (threads: string) => string
}

const completion = {
  pending: 'Completing',
  done: 'completed',
  refused: 'not completed',
  notice: (threads: string) => `Completed ${threads}`,
}

const automatic = { pending: 'Updating', refused: 'not updated' }

const wording: Record<LifecycleAction, Wording> = {
  Complete: completion,
  CompleteNext: completion,
  Reopen: {
    pending: 'Reopening',
    done: 'reopened',
    refused: 'not reopened',
    notice: (threads) => `Reopened ${threads}`,
  },
  Snooze: {
    pending: 'Snoozing',
    done: 'snoozed',
    refused: 'not snoozed',
    notice: (threads) => `Snoozed ${threads}`,
  },
  Wake: {
    pending: 'Waking',
    done: 'woken',
    refused: 'not woken',
    notice: (threads) => `Woke ${threads}`,
  },
  Never: {
    ...automatic,
    done: 'excluded from auto-complete',
    notice: (threads) => `Excluded ${threads} from auto-complete`,
  },
  Inherit: {
    ...automatic,
    done: 'allowed to auto-complete',
    notice: (threads) => `Allowed ${threads} to auto-complete`,
  },
}

const restoration: Wording = {
  pending: 'Restoring',
  done: 'restored',
  refused: 'not restored',
  notice: (threads) => `Restored ${threads}`,
}

export const lifecycleWording = ({ action, undo }: Pick<LifecycleBatch, 'action' | 'undo'>) =>
  undo ? restoration : wording[action]

export const lifecycleSubject = (items: LifecycleBatch['items']) => {
  const [first] = items

  return first && items.length === 1 ? first.title : counted(items.length, 'thread')
}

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
