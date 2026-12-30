import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'

import type { H, WorkspaceResult } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import type { AppModel } from '../../app-state.ts'
import { lifecycleHold } from '../lifecycle-actions.ts'
import type { LifecycleBatch } from '../lifecycle-actions.ts'
import { lifecycleSubject, lifecycleWording } from '../lifecycle-choices.ts'
import { lifecycleNotice, showsLifecycleLine, visibleLifecycleBatch } from '../lifecycle-outcome.ts'
import { lifecycleFailure } from './LifecyclePanel.ts'

const outcome = (batch: LifecycleBatch, item: LifecycleBatch['items'][number]) => {
  const { done, refused } = lifecycleWording(batch)
  const reason = item.blocked ?? (item.error && lifecycleFailure(item.error))

  return reason === null ? done : `${refused}: ${reason}`
}

const undoButton = (h: H, request: number, hold: string | null) =>
  h.button
    .class(buttonClass({ variant: 'link', size: 'xs' }))
    .attrs({ type: 'button', ...describedHint(hold ?? undefined) })
    .disabled(hold !== null)
    .on('click', AppMessage.RequestedLifecycleUndo({ request }))
    .children('Undo')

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
    !undo && item.receipt !== null && undoButton(h, request, hold),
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
    return h.span.class('truncate').children(`${lifecycleWording(batch).pending} ${item.title}…`)
  }

  return settledLine(h, batch, item, lifecycleHold(workspace, model, []))
}

export const lifecycleLine = (h: H, workspace: WorkspaceResult, model: AppModel, hidden: boolean) =>
  h.div
    .class('archive-notice lifecycle-line')
    .attrs({ role: 'status', 'data-place': model.inboxOpen ? 'overview' : 'thread' })
    .children(!hidden && line(h, workspace, model))

const notice = (h: H, workspace: WorkspaceResult, model: AppModel) => {
  const batch = lifecycleNotice(model)

  if (!batch) {
    return undefined
  }

  const { request, phase, items, undo } = batch
  const wording = lifecycleWording(batch)
  const threads = lifecycleSubject(items)

  if (phase === 'Pending') {
    return h.span.class('truncate').children(`${wording.pending} ${threads}…`)
  }

  return [
    h.span.class('truncate').children(wording.notice(threads)),
    !undo && h.span.attr('aria-hidden', 'true').children('·'),
    !undo && undoButton(h, request, lifecycleHold(workspace, model, [])),
  ]
}

export const lifecycleFooter = (h: H, workspace: WorkspaceResult, model: AppModel) =>
  h.div
    .class('archive-notice')
    .attr('role', 'status')
    .children(notice(h, workspace, model))
