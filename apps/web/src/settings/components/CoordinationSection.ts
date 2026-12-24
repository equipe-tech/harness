import { CoordinationSettings } from '@harness/contracts/coordination'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'

import { GetCoordination } from '../../queries/GetCoordination.ts'
import { WorkspaceClient, workspaceFailure } from '../../workspace/services/WorkspaceClient.ts'
import {
  CoordinationChange,
  coordinationChange,
  CoordinationSectionMessage as Message,
  CoordinationSectionModel,
  CoordinationSectionProps,
  eligibleThreads,
  emptyGroup,
  grantLocked,
  observedGroup,
  projectedPolicy,
  unobservedGroup,
} from '../coordination.ts'
import { coordinationThreads } from './CoordinationThreads.ts'
import { switchRow } from './SwitchRow.ts'

export class ChangeCoordination extends Command.Service<ChangeCoordination>()(
  'settings/ChangeCoordination',
  {
    args: { request: CoordinationChange },
    success: CoordinationSettings,
    error: WorkspaceError,
    invalidates: ({ request }) => [GetCoordination.entry({ project: request.project })],
    optimistic: ({ request }) =>
      'action' in request
        ? []
        : [
            GetCoordination.patch({ project: request.project }, (settings) =>
              projectedPolicy(settings, request.change),
            ),
          ],
    writes: (settings, { request }) =>
      settings.project === request.project
        ? [GetCoordination.set({ project: request.project }, settings)]
        : [],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return ({ request }) =>
        ('action' in request ? client.GroupThreads(request) : client.SetCoordination(request)).pipe(
          Effect.mapError(workspaceFailure),
        )
    }),
  )
}

const RefreshCoordination = Command.make(
  'settings/RefreshCoordination',
  { args: { project: CoordinationSettings.fields.project } },
  (args) => GetCoordination.invalidate(args).pipe(Effect.as(Component.noop)),
)

type H = Html.H<typeof Message.Type>

type Result = AsyncResult.AsyncResult<CoordinationSettings, WorkspaceError>

const currentSettings = (result: Result, project: string) =>
  AsyncResult.isSuccess(result) && result.value.project === project ? result.value : undefined

const savedChange = (change: typeof CoordinationChange.Type, result: CoordinationSettings) => {
  const { project } = change

  if (result.project !== project) {
    return Message.FailedChange({ project, reason: 'Unavailable' })
  }

  if (!('action' in change)) {
    return Message.SavedChange({ project })
  }

  const group = result.groups.find(({ id, threads }) =>
    change.action === 'create'
      ? change.threads?.every((thread) => threads.includes(thread))
      : id === change.group,
  )

  if (group && (change.action === 'add' || change.action === 'remove')) {
    return Message.SavedChange({ project })
  }

  return Message.SavedChange({ project, group: group?.id ?? null })
}

const grants = (h: H, settings: CoordinationSettings, disabled: boolean) =>
  h.div.class('settings-rows').children(
    switchRow(h, {
      id: 'coordination-enabled',
      title: 'Allow thread requests',
      detail:
        'Agents in this project can start independent threads and contact threads they start or you select. This does not share conversation history.',
      checked: settings.enabled,
      disabled,
      toggled: (checked) =>
        Message.RequestedChange({
          edit: { _tag: 'ChangedPolicy', change: { _tag: 'Grant', field: 'enabled', checked } },
        }),
    }),
    switchRow(h, {
      id: 'coordination-results',
      title: 'Share final answers',
      detail: 'Return the final answer for successful requests. Otherwise share status only.',
      checked: settings.results,
      disabled: disabled || grantLocked(settings.enabled, settings.results),
      toggled: (checked) =>
        Message.RequestedChange({
          edit: { _tag: 'ChangedPolicy', change: { _tag: 'Grant', field: 'results', checked } },
        }),
    }),
    switchRow(h, {
      id: 'coordination-manage',
      title: 'Allow agents to organize threads',
      detail: 'Let agents group, rename, pin and archive threads.',
      checked: settings.manage,
      disabled: disabled || grantLocked(settings.enabled, settings.manage),
      toggled: (checked) =>
        Message.RequestedChange({
          edit: { _tag: 'ChangedPolicy', change: { _tag: 'Grant', field: 'manage', checked } },
        }),
    }),
  )

const status = (h: H, model: CoordinationSectionModel, live: boolean, waiting: boolean) => {
  if (model.error !== null) {
    return h.p
      .class('settings-row-error')
      .attr('role', 'alert')
      .children(
        model.error === 'InvalidSettings'
          ? 'Settings may have changed. Review permissions, group names and members before trying again.'
          : 'Could not save coordination settings. Try again.',
      )
  }

  return h.span
    .class('settings-row-detail')
    .attr('role', 'status')
    .children(model.saving ? 'Saving…' : waiting ? 'Loading…' : !live ? 'Read-only' : '')
}

export const CoordinationSectionNoDeps = Html.component({
  name: 'CoordinationSection',
  props: CoordinationSectionProps,
  model: CoordinationSectionModel,
  message: Message,
  restore: false,
  queries: {
    settings: {
      query: GetCoordination,
      args: ({ props }) => ({ project: props.project }),
      dropPrevious: true,
      restore: false,
    },
  },
}).make({
  init: () => ({
    ...emptyGroup,
    saving: false,
    error: null,
    panel: 'Recipients',
    search: '',
    page: 0,
  }),
  update: {
    PickedPanel: ($, { panel }) =>
      $.evolve({ panel, search: '', page: 0, open: false, confirming: null }),
    ChangedMenu: ($, { open }) => $.evolve({ open }),
    PickedGroup: ($, { group }) => {
      const settings = currentSettings($.queries.settings, $.props.project)

      if (
        $.model.saving ||
        $.queries.settings.waiting ||
        !settings ||
        (group !== null && !settings.groups.some(({ id }) => id === group))
      ) {
        return $.model
      }

      return $.evolve({ ...emptyGroup, group, search: '', page: 0, error: null })
    },
    EditedName: ($, { name }) => {
      const settings = currentSettings($.queries.settings, $.props.project)

      if ($.model.saving) {
        return $.model
      }

      return $.evolve({
        name,
        error: null,
        ...(settings && !$.queries.settings.waiting && observedGroup($.model, settings)),
      })
    },
    ChangedConfirmation: ($, { confirming }) => $.evolve({ confirming }),
    ToggledSelection: ($, { thread }) => {
      const settings = currentSettings($.queries.settings, $.props.project)

      if (
        !settings ||
        $.model.saving ||
        $.model.group !== null ||
        !eligibleThreads($.props).some(({ id }) => id === thread)
      ) {
        return $.model
      }

      const ids = $.model.selected

      const selected = ids.includes(thread) ? ids.filter((id) => id !== thread) : [...ids, thread]

      return $.evolve({ selected, ...observedGroup({ ...$.model, selected }, settings) })
    },
    EditedSearch: ($, { search }) => $.evolve({ search, page: 0 }),
    PickedPage: ($, { page }) => $.evolve({ page }),
    RequestedChange: ($, { edit }) => {
      const { project, live } = $.props
      const settings = currentSettings($.queries.settings, project)

      if (!settings || !live || $.queries.settings.waiting || $.model.saving) {
        return $.model
      }

      const change = coordinationChange(edit, $.model, settings, $.props)

      if (!change) {
        return $.model
      }

      if (change === 'InvalidSettings') {
        return $.evolve({ error: change }).run(RefreshCoordination.make({ project }))
      }

      return $.evolve({ saving: true, error: null }).run(
        ChangeCoordination.make({ request: change }).pipe(
          Command.match({
            onSuccess: (result) => savedChange(change, result),
            onFailure: ({ reason }) =>
              Message.FailedChange({
                project,
                reason,
                ...(reason === 'InvalidSettings' &&
                  edit._tag === 'SubmittedName' && { review: true }),
              }),
          }),
        ),
      )
    },
    SavedChange: ($, { project, group }) =>
      project === $.props.project && $.model.saving
        ? $.evolve({ saving: false, ...(group !== undefined && { ...emptyGroup, group }) })
        : $.model,
    FailedChange: ($, { project, reason, review }) =>
      project === $.props.project && $.model.saving
        ? $.evolve({
            saving: false,
            error: reason,
            confirming: null,
            ...(review && unobservedGroup),
          })
        : $.model,
    ClickedRefresh: ($) =>
      $.model.saving || $.queries.settings.waiting
        ? $.model
        : $.evolve({ error: null }).run(RefreshCoordination.make({ project: $.props.project })),
  },
  view: (h, model) => {
    const { project, live } = h.props
    const result = h.queries.settings
    const settings = currentSettings(result, project)

    const threads = eligibleThreads(
      h.props,
      model.panel === 'Recipients' ? settings?.recipients : [],
    )

    const waiting = result.waiting || h.patched.settings
    const disabled = !live || waiting || model.saving

    return h.section
      .class('settings-section coordination')
      .attr('aria-labelledby', 'coordination')
      .children(
        h.div.class('settings-section-header').children(
          h.h2
            .class('settings-section-title')
            .attr('id', 'coordination')
            .children('Thread coordination'),
          status(h, model, live, waiting),
          h.button
            .class(buttonClass({ size: 'xs', variant: 'ghost' }))
            .attrs({ type: 'button', 'aria-label': 'Refresh coordination settings' })
            .disabled(waiting || model.saving)
            .on('click', Message.ClickedRefresh())
            .children('Refresh'),
        ),
        settings
          ? [
              grants(h, settings, disabled),
              ...coordinationThreads(h, model, settings, threads, h.props.threads, disabled),
            ]
          : !waiting &&
              h.p
                .class('settings-row-error')
                .attr('role', 'alert')
                .children('Could not load coordination settings. Refresh to try again.'),
      )
  },
})

export const CoordinationSection = CoordinationSectionNoDeps.pipe(
  Component.provide(
    Layer.merge(GetCoordination.layer, ChangeCoordination.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)
