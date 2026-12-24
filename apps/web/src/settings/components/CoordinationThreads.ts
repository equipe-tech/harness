import type { CoordinationSettings } from '@harness/contracts/coordination'
import { threadTitleLimit } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import type { Html } from 'effect/ui/html'
import { makeSelect } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { inputClass } from '#components/Input'

import { isArchived } from '../../workspace/thread-summary.ts'
import {
  CoordinationSectionMessage as Message,
  grantLocked,
  groupEdit,
  Panel,
  sameGroup,
} from '../coordination.ts'
import type { CoordinationSectionModel as Model } from '../coordination.ts'
import { segments } from './Segments.ts'
import { settingsSelectRow } from './SettingsSelect.ts'
import { switchRow } from './SwitchRow.ts'

type H = Html.H<typeof Message.Type>

type Group = CoordinationSettings['groups'][number]

const pageSize = 10
const secondary = buttonClass({ variant: 'secondary', size: 'xs' })
const GroupPicker = makeSelect({ value: Schema.String })

const panelSwitch = segments(Panel, 'Thread options', (panel): typeof Message.Type =>
  Message.PickedPanel({ panel }),
)

const confirmUngroup = (h: H, group: Group, disabled: boolean, changed: boolean) =>
  h.div.class('settings-row coordination-actions').children(
    h.span
      .class('settings-row-detail')
      .children(
        changed
          ? 'This group changed. Cancel and review its members.'
          : `Ungroup “${group.name}”? All threads will stay in the project.`,
      ),
    h.div.class('settings-row-control').children(
      h.button
        .class(secondary)
        .attr('type', 'button')
        .disabled(disabled)
        .on('click', Message.ChangedConfirmation({ confirming: null }))
        .children('Cancel'),
      h.button
        .class(buttonClass({ variant: 'destructive', size: 'xs' }))
        .attr('type', 'button')
        .disabled(disabled || changed)
        .on(
          'click',
          Message.RequestedChange({ edit: { _tag: 'ConfirmedUngroup', group: group.id } }),
        )
        .children('Confirm ungroup'),
    ),
  )

const nameEditor = (
  h: H,
  model: Model,
  current: Group | undefined,
  disabled: boolean,
  valid: boolean,
) => {
  const submit = Message.RequestedChange({ edit: { _tag: 'SubmittedName' } })

  if (current && model.confirming) {
    return confirmUngroup(h, current, disabled, !sameGroup(model.confirming, current))
  }

  return h.div.class('settings-row coordination-actions').children(
    h.input
      .class(inputClass({ size: 'sm' }))
      .attrs({
        'aria-label': 'Group name',
        placeholder: 'Group name',
        maxlength: String(threadTitleLimit),
        autocomplete: 'off',
      })
      .value(model.name ?? current?.name ?? '')
      .disabled(disabled)
      .on('input', ({ value }) => Message.EditedName({ name: value }))
      .on('keydown', ({ key, composing }) => (key === 'Enter' && !composing ? submit : undefined), {
        preventDefault: true,
      }),
    h.div.class('settings-row-control').children(
      h.button
        .class(secondary)
        .attr('type', 'button')
        .disabled(disabled || !valid)
        .on('click', submit)
        .children(current ? 'Rename group' : 'Create group'),
      current &&
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs' }))
          .attr('type', 'button')
          .disabled(disabled)
          .on('click', Message.ChangedConfirmation({ confirming: current }))
          .children('Ungroup'),
    ),
  )
}

const groupEditor = (
  h: H,
  model: Model,
  settings: CoordinationSettings,
  threads: ReadonlyArray<ThreadSummary>,
  disabled: boolean,
) => {
  const current = settings.groups.find(({ id }) => id === model.group)
  const missing = model.group !== null && !current
  const selected = new Set(model.selected)
  const stale = threads.filter(({ id }) => selected.has(id)).length !== selected.size
  const names = Map.groupBy(settings.groups, ({ name }) => name)

  return h.div.class('settings-rows').children(
    settingsSelectRow(h, 'Thread group', GroupPicker, {
      key: 'thread-group',
      open: model.open && !disabled,
      disabled,
      value: model.group ?? '',
      items: [
        { value: '', label: 'New group' },
        ...(missing && model.group
          ? [{ value: model.group, label: 'Unavailable', disabled: true }]
          : []),
        ...settings.groups.map(({ id, name }) => ({
          value: id,
          label: names.get(name)?.length === 1 ? name : `${id.slice(0, 8)} · ${name}`,
        })),
      ],
      picked: (group) => Message.PickedGroup({ group: group || null }),
      changedOpen: (open) => Message.ChangedMenu({ open }),
    }),
    !missing && nameEditor(h, model, current, disabled, !!groupEdit(model, settings, threads)),
    selected.size > 0 &&
      !stale &&
      h.div
        .class('settings-row')
        .children(
          h.span
            .class('settings-row-detail')
            .attr('role', 'status')
            .children(
              `${selected.size} selected. Creating a group moves these threads out of any other groups.`,
            ),
        ),
    stale &&
      h.div.class('settings-row').children(
        h.p
          .class('settings-row-error')
          .attr('role', 'alert')
          .children('A selected thread is no longer available.'),
        h.button
          .class(secondary)
          .attr('type', 'button')
          .disabled(disabled)
          .on('click', Message.PickedGroup({ group: null }))
          .children('Clear selection'),
      ),
  )
}

const membershipLabel = (model: Model, thread: ThreadSummary, membership: Group | undefined) => {
  if (model.group === null) {
    return model.selected.includes(thread.id) ? 'Selected' : 'Select'
  }

  if (!membership) {
    return 'Add'
  }

  return membership.id === model.group ? 'Remove' : 'Move here'
}

const threadRow = (
  h: H,
  model: Model,
  thread: ThreadSummary,
  membership: Group | undefined,
  recipient: boolean,
  disabled: boolean,
) => {
  const { id, title } = thread
  const detail = membership ? `${membership.name} · ${id}` : id

  if (model.panel === 'Recipients') {
    return switchRow(h, {
      id: `recipient-${id}`,
      title,
      detail: `Project-wide · ${isArchived(thread) ? 'Archived · ' : ''}${detail}`,
      checked: recipient,
      disabled,
      toggled: (checked) =>
        Message.RequestedChange({
          edit: { _tag: 'ChangedPolicy', change: { _tag: 'Recipient', thread: id, checked } },
        }),
    })
  }

  const label = membershipLabel(model, thread, membership)

  return h.div.class('settings-row').children(
    h.div
      .class('settings-row-text')
      .children(
        h.span.class('settings-row-title').children(title),
        h.span.class('settings-row-detail').children(detail),
      ),
    h.button
      .class(secondary)
      .attrs({
        type: 'button',
        'aria-label': `${label} ${title}`,
        'aria-pressed': model.group === null ? `${model.selected.includes(id)}` : undefined,
      })
      .disabled(disabled)
      .on(
        'click',
        model.group === null
          ? Message.ToggledSelection({ thread: id })
          : Message.RequestedChange({
              edit: {
                _tag: 'ChangedMember',
                thread: id,
                group: model.group,
                member: membership?.id !== model.group,
              },
            }),
      )
      .children(label),
  )
}

const startRows = (
  h: H,
  settings: CoordinationSettings,
  summaries: ReadonlyArray<ThreadSummary>,
  disabled: boolean,
) => {
  if (!settings.starts.length) {
    return []
  }

  const titles = new Map(
    summaries
      .values()
      .filter(({ project }) => project === settings.project)
      .map(({ id, title }) => [id, title] as const),
  )

  return settings.starts.map(({ source, target }) => {
    const from = titles.get(source) ?? source
    const to = titles.get(target) ?? target
    const label = `${from} → ${to}`
    const detail = `Started thread · ${source} → ${target}`

    return {
      key: `start-${target}`,
      search: `${label} ${detail}`,
      render: () =>
        h.div.class('settings-row').children(
          h.div
            .class('settings-row-text')
            .children(
              h.div.class('settings-row-title').children(label),
              h.div.class('settings-row-detail').children(detail),
              settings.recipients.includes(target) &&
                h.div.class('settings-row-detail').children('Project-wide access will remain on.'),
            ),
          h.button
            .class(secondary)
            .attrs({ type: 'button', 'aria-label': `Revoke start contact from ${from} to ${to}` })
            .disabled(disabled)
            .on(
              'click',
              Message.RequestedChange({
                edit: { _tag: 'ChangedPolicy', change: { _tag: 'RevokeStart', source, target } },
              }),
            )
            .children('Revoke'),
        ),
    }
  })
}

const threadRows = (
  h: H,
  model: Model,
  settings: CoordinationSettings,
  threads: ReadonlyArray<ThreadSummary>,
  summaries: ReadonlyArray<ThreadSummary>,
  disabled: boolean,
) => {
  const memberships = new Map(
    settings.groups.flatMap((group) => group.threads.map((id) => [id, group] as const)),
  )

  const recipients = new Set(settings.recipients)

  const rows = model.panel === 'Recipients' ? startRows(h, settings, summaries, disabled) : []

  for (const thread of threads) {
    const membership = memberships.get(thread.id)
    const recipient = recipients.has(thread.id)
    const locked = model.panel === 'Recipients' && grantLocked(settings.enabled, recipient)

    rows.push({
      key: `thread-${thread.id}`,
      search: `${thread.title} ${thread.id} ${membership?.name ?? ''}`,
      render: () => threadRow(h, model, thread, membership, recipient, disabled || locked),
    })
  }

  return rows
}

const threadList = (h: H, model: Model, rows: ReturnType<typeof threadRows>) => {
  const query = model.search.trim().toLowerCase()
  const matches = rows.filter(({ search }) => search.toLowerCase().includes(query))

  const pages = Math.ceil(matches.length / pageSize)
  const page = Math.max(0, Math.min(model.page, pages - 1))
  const visible = matches.slice(page * pageSize, (page + 1) * pageSize)

  return [
    (rows.length > pageSize || model.search !== '') &&
      h.input
        .class(inputClass({ size: 'sm' }))
        .attrs({
          type: 'search',
          'aria-label': 'Filter project threads',
          placeholder: 'Filter project threads',
        })
        .value(model.search)
        .on('input', ({ value }) => Message.EditedSearch({ search: value })),
    h.div
      .class('settings-rows coordination-threads')
      .children(
        visible.length
          ? visible.map(({ key, render }) => h.div.key(key).children(render()))
          : h.p
              .class('settings-row settings-row-empty')
              .children(query ? 'No matching threads.' : 'No active threads.'),
      ),
    pages > 1 &&
      h.div.class('settings-row-control').children(
        h.button
          .class(secondary)
          .attr('type', 'button')
          .disabled(page === 0)
          .on('click', Message.PickedPage({ page: Math.max(0, page - 1) }))
          .children('Previous'),
        h.span.class('settings-row-detail').children(`${page + 1} / ${pages}`),
        h.button
          .class(secondary)
          .attr('type', 'button')
          .disabled(page + 1 === pages)
          .on('click', Message.PickedPage({ page: page + 1 }))
          .children('Next'),
      ),
  ]
}

export const coordinationThreads = (
  h: H,
  model: Model,
  settings: CoordinationSettings,
  threads: ReadonlyArray<ThreadSummary>,
  summaries: ReadonlyArray<ThreadSummary>,
  disabled: boolean,
) => {
  const groups = model.panel === 'Groups'
  const missing = model.group !== null && !settings.groups.some(({ id }) => id === model.group)

  return [
    panelSwitch(h, model.panel),
    h.p
      .class('settings-row-detail')
      .children(
        groups
          ? 'Groups organize the sidebar without granting access. Select threads for a new group or choose a group to edit.'
          : settings.enabled
            ? 'Only the starter can contact a new thread. Turn on a switch to allow all project agents. Turning it off also revokes the starter’s access.'
            : 'Requests are off. You can revoke saved permissions before turning requests back on.',
      ),
    groups && groupEditor(h, model, settings, threads, disabled),
    ...threadList(
      h,
      model,
      threadRows(
        h,
        model,
        settings,
        threads,
        summaries,
        disabled || (groups && (missing || model.confirming !== null)),
      ),
    ),
  ]
}
