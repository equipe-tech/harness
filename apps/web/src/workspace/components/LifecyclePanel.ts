import type { Workspace } from '@harness/contracts/workspace-rpc'

import { buttonClass } from '#components/Button'
import { inputClass } from '#components/Input'

import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import type { AppModel } from '../../app-state.ts'
import { counted } from '../count-label.ts'
import { currentLifecycleReview, lifecycleChange } from '../lifecycle-actions.ts'
import type { LifecycleAction, LifecycleBatch } from '../lifecycle-actions.ts'
import { bulkButton } from './BulkThreads.ts'

const labels: Record<LifecycleAction, string> = {
  Complete: 'Complete',
  CompleteNext: 'Complete and open next',
  Reopen: 'Reopen',
  Snooze: 'Snooze',
  Wake: 'Wake',
  Never: 'Never auto-complete',
  Inherit: 'Use project settings',
}

type Item = LifecycleBatch['items'][number]

export const lifecycleFailure = (reason: NonNullable<Item['error']>) => {
  switch (reason) {
    case 'Busy':
      return 'Thread changed. Try again.'
    case 'OpenRun':
      return 'Unfinished work'
    case 'InvalidSettings':
      return 'Check the action or wake time'
    case 'ReadOnly':
      return 'Read-only'
    default:
      return reason
  }
}

const resultText = (item: Item, review: boolean) => {
  if (item.blocked) {
    return 'Skipped: ' + item.blocked
  }

  if (review) {
    return 'Eligible'
  }

  if (item.error) {
    return 'Failed: ' + lifecycleFailure(item.error)
  }

  return item.receipt ? 'Succeeded' : 'Pending'
}

const pageSize = 12

const targets = (h: H, { items, offset, request, phase }: LifecycleBatch) => {
  const end = Math.min(items.length, offset + pageSize)

  return [
    h.ul
      .class('bulk-thread-items')
      .children(
        items
          .slice(offset, end)
          .map((item) =>
            h.li
              .key(item.id)
              .children(
                h.span.class('truncate').attr('title', item.title).children(item.title),
                h.span.children(resultText(item, phase === 'Review')),
              ),
          ),
      ),
    items.length > pageSize &&
      h.div
        .class('bulk-thread-buttons')
        .children(
          bulkButton(
            h,
            'Previous',
            AppMessage.PagedLifecycle({ request, offset: Math.max(0, offset - pageSize) }),
            offset === 0,
          ),
          h.span.children(String(offset + 1), '-', String(end), ' of ', String(items.length)),
          bulkButton(
            h,
            'Next',
            AppMessage.PagedLifecycle({ request, offset: end }),
            end === items.length,
          ),
        ),
  ]
}

const close = (h: H, request: number, label: string) =>
  bulkButton(h, label, AppMessage.DismissedLifecycle({ request }))

const undoLabel = (batch: LifecycleBatch, saved: number, archiveUndo: boolean) =>
  batch.items.length === 1 && !archiveUndo ? 'Undo' : 'Undo (' + saved + ')'

const results = (h: H, batch: LifecycleBatch, archiveUndo: boolean) => {
  const { request, action, items, undo } = batch
  const saved = items.filter((item) => item.receipt).length
  const failed = items.filter((item) => item.error).length
  const skipped = items.filter((item) => item.blocked).length
  const pending = items.length - saved - failed - skipped

  return [
    h.p
      .attr('role', failed ? 'alert' : 'status')
      .children(
        undo && 'Undo: ',
        action === 'CompleteNext' ? 'Complete' : labels[action],
        ': ',
        pending > 0 && pending + ' pending, ',
        saved + ' succeeded',
        failed > 0 && ', ' + failed + ' failed',
        skipped > 0 && ', ' + skipped + ' skipped',
      ),
    ...targets(h, batch),
    batch.phase === 'Results' &&
      h.div
        .class('bulk-thread-buttons')
        .children(
          !undo &&
            saved > 0 &&
            bulkButton(
              h,
              undoLabel(batch, saved, archiveUndo),
              AppMessage.RequestedLifecycleUndo({ request }),
            ),
          close(h, request, 'Dismiss'),
        ),
  ]
}

const resetTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' })

const snoozePicker = (h: H, { request, snooze }: LifecycleBatch) => {
  const { preset, quota, wakeOnResult, custom } = snooze

  const choice = (key: typeof preset, label: string) =>
    h.button
      .class(buttonClass({ variant: preset === key ? 'primary' : 'secondary', size: 'xs' }))
      .attrs({ type: 'button', 'aria-pressed': preset === key ? 'true' : 'false' })
      .on('click', AppMessage.PickedSnooze({ request, preset: key }))
      .children(label)

  return h.div.class('lifecycle-snooze').children(
    h.div
      .class('bulk-thread-buttons')
      .attrs({ role: 'group', 'aria-label': 'Snooze until' })
      .children(
        choice('HalfHour', '30 min'),
        choice('Hour', '1 hour'),
        choice('LaterToday', 'Later today'),
        choice('TomorrowMorning', 'Tomorrow morning'),
        choice('Day', '24 hours'),
        choice('NextWeek', 'Next week'),
        choice('Week', '1 week'),
        choice('Indefinite', 'Indefinitely'),
        quota !== null && choice('Quota', 'Quota reset · ' + resetTime.format(quota)),
        choice('Custom', 'Custom'),
      ),
    preset === 'Custom' &&
      h.input
        .class(inputClass({ size: 'sm' }))
        .attrs({ type: 'datetime-local', 'aria-label': 'Wake time (local)' })
        .value(custom)
        .on('input', ({ value }) => AppMessage.EditedSnooze({ request, custom: value })),
    h.button
      .class(buttonClass({ variant: 'ghost', size: 'xs' }))
      .attrs({ type: 'button', 'aria-pressed': wakeOnResult ? 'true' : 'false' })
      .on('click', AppMessage.ToggledWakeOnResult({ request }))
      .children('Wake on result: ', wakeOnResult ? 'On' : 'Off'),
    h.p.children('Input, questions, pauses and failures always wake the thread.'),
  )
}

const review = (h: H, model: AppModel, batch: LifecycleBatch) => {
  const { action, items, request } = batch
  const count = items.filter(({ blocked }) => !blocked).length
  const change = lifecycleChange(batch, model.sidebarNow)

  return [
    h.strong.children(labels[action], ' ', counted(count, 'thread'), '?'),
    ...targets(h, batch),
    action === 'Snooze' && snoozePicker(h, batch),
    change?._tag === 'Snooze' &&
      change.until !== null &&
      h.p.children('Wake: ', resetTime.format(change.until)),
    !change && h.p.attr('role', 'alert').children('Choose a valid future wake time.'),
    h.div
      .class('bulk-thread-buttons')
      .children(
        close(h, request, 'Cancel'),
        bulkButton(
          h,
          labels[action] + ' (' + count + ')',
          AppMessage.ConfirmedLifecycle({ request }),
          !change || count === 0,
        ),
      ),
  ]
}

export const lifecyclePanel = (h: H, model: AppModel, workspace: Workspace) => {
  const batch = model.lifecycleBatch

  if (!batch || workspace.preview) {
    return
  }

  const changed =
    batch.phase === 'Changed' ||
    (batch.phase === 'Review' && !currentLifecycleReview(workspace, model, batch))

  return h.div
    .class('sidebar-groups', 'lifecycle-panel')
    .children(
      changed
        ? [
            h.p
              .attr('role', 'alert')
              .children('Threads changed. Nothing submitted. Select the threads again.'),
            close(h, batch.request, 'Close review'),
          ]
        : batch.phase === 'Review'
          ? review(h, model, batch)
          : results(h, batch, model.archiveNotice !== null),
    )
}
