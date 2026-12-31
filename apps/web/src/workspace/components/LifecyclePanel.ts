import type { Workspace } from '@harness/contracts/workspace-rpc'

import { buttonClass } from '#components/Button'
import { inputClass } from '#components/Input'

import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import type { AppModel } from '../../app-state.ts'
import { counted } from '../count-label.ts'
import { currentLifecycleReview, lifecycleChange } from '../lifecycle-actions.ts'
import type { LifecycleBatch } from '../lifecycle-actions.ts'
import { lifecycleWording } from '../lifecycle-choices.ts'
import { panelButton, panelPager } from './SidebarPanel.ts'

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

const itemNote = ({ blocked, error }: Item) => blocked ?? (error && lifecycleFailure(error))

const pageSize = 12

const targets = (h: H, { offset, request }: LifecycleBatch, items: ReadonlyArray<Item>) => {
  return [
    h.ul
      .class('bulk-thread-items')
      .children(
        items
          .slice(offset, offset + pageSize)
          .map((item) =>
            h.li
              .key(item.id)
              .children(
                h.span.class('truncate').attr('title', item.title).children(item.title),
                itemNote(item) !== null && h.span.children(itemNote(item)),
              ),
          ),
      ),
    items.length > pageSize &&
      panelPager(h, { first: offset, size: pageSize, total: items.length }, (first) =>
        AppMessage.PagedLifecycle({ request, offset: first }),
      ),
  ]
}

const close = (h: H, request: number, label: string) =>
  panelButton(h, label, AppMessage.DismissedLifecycle({ request }))

const refusals = (h: H, batch: LifecycleBatch) => [
  h.p
    .attr('role', 'alert')
    .children(`${counted(batch.items.length, 'thread')} ${lifecycleWording(batch).refused}`),
  ...targets(h, batch, batch.items),
  h.div.class('panel-actions').children(close(h, batch.request, 'Dismiss')),
]

const resetTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' })

const snoozePicker = (h: H, { request, snooze }: LifecycleBatch) => {
  const { preset, quota, wakeOnResult, custom } = snooze

  const choice = (key: typeof preset, label: string) =>
    h.button
      .class(
        buttonClass({ variant: preset === key ? 'primary' : 'secondary', size: 'xs' }),
        (key === 'Quota' || key === 'Custom') && 'snooze-preset-wide',
      )
      .attrs({ type: 'button', 'aria-pressed': preset === key ? 'true' : 'false' })
      .on('click', AppMessage.PickedSnooze({ request, preset: key }))
      .children(label)

  return h.div.class('lifecycle-snooze').children(
    h.div
      .class('snooze-presets')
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

const snoozeReview = (h: H, model: AppModel, batch: LifecycleBatch) => {
  const { items, request } = batch
  const count = items.filter(({ blocked }) => !blocked).length
  const change = lifecycleChange(batch, model.sidebarNow)

  return [
    h.strong.children(`Snooze ${counted(count, 'thread')}`),
    ...targets(h, batch, items),
    snoozePicker(h, batch),
    change?._tag === 'Snooze' &&
      change.until !== null &&
      h.p.children('Wake: ', resetTime.format(change.until)),
    !change && h.p.attr('role', 'alert').children('Choose a valid future wake time.'),
    h.div.class('panel-actions').children(
      close(h, request, 'Cancel'),
      panelButton(h, `Snooze (${count})`, AppMessage.ConfirmedLifecycle({ request }), {
        variant: 'primary',
        disabled: !change || count === 0,
      }),
    ),
  ]
}

export const lifecyclePanel = (
  h: H,
  model: AppModel,
  workspace: Workspace,
  batch: LifecycleBatch,
) => {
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
            h.div.class('panel-actions').children(close(h, batch.request, 'Close review')),
          ]
        : batch.phase === 'Review'
          ? snoozeReview(h, model, batch)
          : refusals(h, batch),
    )
}
