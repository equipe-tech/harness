import { MemoryPolicy } from '@harness/contracts/memory'
import type { MemoryView } from '@harness/contracts/memory'
import type { ProjectSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import type { Html } from 'effect/ui/html'
import { makeSelect } from 'effect/ui/kit'

import { browsing, MemoryPageMessage as Message } from '../memory-page.ts'
import type { MemoryPageModel } from '../memory-page.ts'
import { settingsSelect } from './SettingsSelect.ts'
import { switchRow } from './SwitchRow.ts'

type H = Html.H<typeof Message.Type>

const Scope = makeSelect({ value: Schema.String })
const History = makeSelect({ value: MemoryPolicy.fields.history })

type Projects = AsyncResult.AsyncResult<ReadonlyArray<ProjectSummary>, WorkspaceError>

const projectChoices = (projects: Projects, project: string | null) => {
  const choices = AsyncResult.isSuccess(projects) ? projects.value : []
  const missing = project !== null && !choices.some(({ path }) => path === project)

  return [
    { value: '', label: 'Personal' },
    ...(missing ? [{ value: project, label: project, disabled: true }] : []),
    ...choices.map(({ path, name, shown }) => ({
      value: path,
      label: choices.some((other) => other.path !== path && other.name === name)
        ? `${name} · ${shown}`
        : name,
    })),
  ]
}

const scopeDetail = (model: MemoryPageModel, projects: Projects) => {
  if (AsyncResult.isFailure(projects)) {
    return 'Could not load projects. Refresh to try again.'
  }

  if (!model.project) {
    return 'Include these preferences in model requests for projects that use memory.'
  }

  const selected =
    AsyncResult.isSuccess(projects) && projects.value.find(({ path }) => path === model.project)

  return selected ? selected.shown : model.project
}

export const memoryScopeRow = (h: H, model: MemoryPageModel, projects: Projects) => {
  const disabled = !browsing(model) || projects.waiting

  return h.div.class('settings-row').children(
    h.div
      .class('settings-row-text')
      .children(
        h.span.class('settings-row-title').attr('id', 'memory-scope').children('Manage memory'),
        h.span
          .class('settings-row-detail memory-wrap')
          .attr('id', 'memory-scope-detail')
          .children(scopeDetail(model, projects)),
      ),
    settingsSelect(h, Scope, {
      key: 'memory-scope',
      labelledBy: 'memory-scope',
      describedBy: 'memory-scope-detail',
      open: model.menu === 'Scope' && !disabled,
      disabled,
      value: model.project ?? '',
      items: projectChoices(projects, model.project),
      picked: (value) => Message.PickedScope({ project: value || null }),
      changedOpen: (open) => Message.ChangedMenu({ menu: open ? 'Scope' : null }),
    }),
  )
}

const historyLabels = {
  Private: 'Explicit links only',
  User: 'User messages',
  All: 'Messages and tools',
}

const historyChoices = MemoryPolicy.fields.history.literals.map((value) => ({
  value,
  label: historyLabels[value],
}))

const historyDetail = {
  Private: 'Only user messages from threads you link are accessible.',
  User: 'Agents can search your messages in active threads in this project.',
  All: 'Agents can search titles, messages, replies, tool inputs and tool results in active threads in this project.',
}

const historyRow = (h: H, model: MemoryPageModel, policy: MemoryPolicy, disabled: boolean) =>
  h.div.class('settings-row').children(
    h.div.class('settings-row-text').children(
      h.span.class('settings-row-title').attr('id', 'memory-history').children('Other threads'),
      h.span
        .class('settings-row-detail')
        .attr('id', 'memory-history-detail')
        .children(historyDetail[policy.enabled ? policy.history : 'Private']),
    ),
    settingsSelect(h, History, {
      key: 'memory-history',
      labelledBy: 'memory-history',
      describedBy: 'memory-history-detail',
      open: model.menu === 'History' && !disabled,
      disabled,
      value: policy.history,
      items: historyChoices,
      picked: (history) => Message.EditedPolicy({ policy: { ...policy, history } }),
      changedOpen: (open) => Message.ChangedMenu({ menu: open ? 'History' : null }),
    }),
  )

const workerDetail = ({ history }: MemoryPolicy) =>
  history === 'Private'
    ? 'Let workers use the same notes as the main agent. They cannot read threads you link.'
    : 'Let workers use the same notes and thread access as the main agent.'

export const memoryAccess = (h: H, model: MemoryPageModel, view: MemoryView, writable: boolean) => {
  const policy = model.panel._tag === 'Access' ? model.panel.policy : view.policy
  const disabled = !writable || !(browsing(model) || model.panel._tag === 'Access')

  return [
    switchRow(h, {
      id: 'memory-enabled',
      title: view.project ? 'Use memory in this project' : 'Use personal preferences',
      detail: view.project
        ? 'Include saved notes in model requests and allow the selected access to other threads.'
        : 'Project preferences with the same topic take precedence.',
      checked: policy.enabled,
      disabled,
      toggled: (enabled) => Message.EditedPolicy({ policy: { ...policy, enabled } }),
    }),
    view.project && historyRow(h, model, policy, disabled || !policy.enabled),
    view.project &&
      switchRow(h, {
        id: 'memory-workers',
        title: 'Worker access',
        detail: workerDetail(policy),
        checked: policy.workers,
        disabled: disabled || !policy.enabled,
        toggled: (workers) => Message.EditedPolicy({ policy: { ...policy, workers } }),
      }),
  ]
}
