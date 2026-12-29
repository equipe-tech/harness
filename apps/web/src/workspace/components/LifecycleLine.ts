import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'

import type { H, WorkspaceResult } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import type { AppModel } from '../../app-state.ts'
import { lifecycleHold, showsLifecycleLine, visibleLifecycleBatch } from '../lifecycle-actions.ts'
import type { LifecycleAction, LifecycleBatch } from '../lifecycle-actions.ts'
import { lifecycleFailure } from './LifecyclePanel.ts'

type Wording = { readonly pending: string; readonly done: string; readonly refused: string }

const completion = { pending: 'Completing', done: 'completed', refused: 'not completed' }
const automatic = { pending: 'Updating', refused: 'not updated' }

const wording: Record<LifecycleAction, Wording> = {
  Complete: completion,
  CompleteNext: completion,
  Reopen: { pending: 'Reopening', done: 'reopened', refused: 'not reopened' },
  Snooze: { pending: 'Snoozing', done: 'snoozed', refused: 'not snoozed' },
  Wake: { pending: 'Waking', done: 'woken', refused: 'not woken' },
  Never: { ...automatic, done: 'excluded from auto-complete' },
  Inherit: { ...automatic, done: 'allowed to auto-complete' },
}

const restoration = { pending: 'Restoring', done: 'restored', refused: 'not restored' }

const outcome = ({ action, undo }: LifecycleBatch, item: LifecycleBatch['items'][number]) => {
  const { done, refused } = undo ? restoration : wording[action]
  const reason = item.blocked ?? (item.error && lifecycleFailure(item.error))

  return reason === null ? done : `${refused}: ${reason}`
}

const settledLine = (
  h: H,
  batch: LifecycleBatch,
  item: LifecycleBatch['items'][number],
  hold: string | null,
) => {
  const { request, undo } = batch

  return [
    h.span.class('truncate').attr('title', item.title).children(item.title),
    h.span.class('lifecycle-line-outcome').children(` ${outcome(batch, item)}`),
    !undo &&
      item.receipt !== null &&
      h.button
        .class(buttonClass({ variant: 'link', size: 'xs' }))
        .attrs({ type: 'button', ...describedHint(hold ?? undefined) })
        .disabled(hold !== null)
        .on('click', AppMessage.RequestedLifecycleUndo({ request }))
        .children('Undo'),
    h.button
      .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
      .attrs({ type: 'button', 'aria-label': 'Dismiss' })
      .on('click', AppMessage.DismissedLifecycle({ request }))
      .children(icon(h, 'close')),
  ]
}

const line = (h: H, workspace: WorkspaceResult, model: AppModel) => {
  const batch = visibleLifecycleBatch(model)
  const item = batch?.items[0]

  if (!batch || !item || model.settings !== null || !showsLifecycleLine(batch)) {
    return undefined
  }

  if (batch.phase === 'Pending') {
    const { pending } = batch.undo ? restoration : wording[batch.action]

    return h.span.class('truncate').children(`${pending} ${item.title}…`)
  }

  return settledLine(h, batch, item, lifecycleHold(workspace, model, []))
}

export const lifecycleLine = (h: H, workspace: WorkspaceResult, model: AppModel, hidden: boolean) =>
  h.div
    .class('archive-notice lifecycle-line')
    .attrs({ role: 'status', 'data-place': model.inboxOpen ? 'overview' : 'thread' })
    .children(!hidden && line(h, workspace, model))
