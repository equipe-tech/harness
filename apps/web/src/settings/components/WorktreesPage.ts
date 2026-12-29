import { CleanStorage, RetentionHours, StoragePolicy } from '@harness/contracts/workspace-repair'
import type { StorageReport } from '@harness/contracts/workspace-repair'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { makeSelect } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { GetStorage } from '../../queries/GetStorage.ts'
import { WorkspaceClient, workspaceCall } from '../../workspace/services/WorkspaceClient.ts'
import { CheckoutDefaults } from '../checkout-defaults.ts'
import { settingsSelectRow } from './SettingsSelect.ts'
import { canClean, sameTarget, storageUsage } from './StorageUsage.ts'
import { switchRow } from './SwitchRow.ts'

export class SetStoragePolicy extends Command.Service<SetStoragePolicy>()(
  'settings/SetStoragePolicy',
  {
    args: StoragePolicy.fields,
    error: WorkspaceError,
    invalidates: () => [GetStorage.entry({})],
  },
) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.SetStoragePolicy))
}

export class CleanWorktree extends Command.Service<CleanWorktree>()('settings/CleanStorage', {
  args: CleanStorage.fields,
  error: WorkspaceError,
  invalidates: () => [GetStorage.entry({})],
}) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.CleanStorage))
}

const RefreshStorage = Command.make('settings/RefreshStorage', { args: {} }, () =>
  GetStorage.invalidate().pipe(Effect.as(Component.noop)),
)

const Activity = UiSchema.TaggedEnum({
  Idle: {},
  Saving: { policy: StoragePolicy },
  Reviewing: { target: CleanStorage },
  Cleaning: { path: Schema.String },
  Failed: { reason: WorkspaceError.fields.reason, path: Schema.NullOr(Schema.String) },
})

const WorktreesPageModel = Schema.Struct({ open: Schema.Boolean, activity: Activity })

const WorktreesPageEvents = UiSchema.TaggedEnum({
  RequestedDefaults: { defaults: CheckoutDefaults },
})

const WorktreesPageMessage = UiSchema.TaggedEnum({
  ToggledNewWorktree: { newWorktree: Schema.Boolean },
  ToggledFromRemote: { fromRemote: Schema.Boolean },
  ClickedRefresh: {},
  ChangedReport: {},
  ChangedMenu: { open: Schema.Boolean },
  EditedPolicy: {
    change: Schema.Union([
      Schema.Struct({ hours: RetentionHours }),
      Schema.Struct({ snapshotChanges: Schema.Boolean }),
    ]),
  },
  RequestedCleanup: { target: CleanStorage },
  CancelledCleanup: {},
  ConfirmedCleanup: { target: CleanStorage },
  SucceededWrite: {},
  FailedWrite: { reason: WorkspaceError.fields.reason },
})

type H = Html.H<typeof WorktreesPageMessage.Type>

type Report = AsyncResult.AsyncResult<StorageReport, WorkspaceError>

type Model = typeof WorktreesPageModel.Type

const busy = ({ activity }: Model) => activity._tag === 'Saving' || activity._tag === 'Cleaning'

const currentReport = (model: Model, live: boolean, report: Report) =>
  live && !busy(model) && !report.waiting && AsyncResult.isSuccess(report)
    ? report.value
    : undefined

const eligibleTarget = (report: StorageReport | undefined, target: CleanStorage) =>
  report?.entries.some((entry) => sameTarget(entry, target) && canClean(entry))

const receipt = Command.match({
  onSuccess: () => WorktreesPageMessage.SucceededWrite(),
  onFailure: ({ reason }: WorkspaceError) => WorktreesPageMessage.FailedWrite({ reason }),
})

const Retention = makeSelect({ value: Schema.String })

const labels = {
  0: 'Immediately',
  1: '1 hour',
  24: '1 day',
  72: '3 days',
  168: '7 days',
  Keep: 'Keep',
}

const periods = RetentionHours.literals.map((hours) => ({
  value: String(hours),
  label: labels[hours],
}))

const defaultsSection = (h: H, { newWorktree, fromRemote }: CheckoutDefaults) =>
  h.section
    .class('settings-section')
    .attr('aria-labelledby', 'settings-new-chats')
    .children(
      h.h2.class('settings-section-title').attr('id', 'settings-new-chats').children('New chats'),
      h.div.class('settings-rows').children(
        switchRow(h, {
          id: 'default-new-worktree',
          title: 'New worktree',
          detail: 'Start new chats in their own worktree and keep your checkout untouched.',
          checked: newWorktree,
          toggled: (checked) => WorktreesPageMessage.ToggledNewWorktree({ newWorktree: checked }),
        }),
        switchRow(h, {
          id: 'default-from-remote',
          title: 'Start from remote',
          detail:
            'Create worktrees from the latest remote commits when the base branch has a remote.',
          checked: fromRemote,
          toggled: (checked) => WorktreesPageMessage.ToggledFromRemote({ fromRemote: checked }),
        }),
      ),
    )

const policySection = (h: H, model: Model, report: StorageReport, disabled: boolean) => {
  const { hours, snapshotChanges } =
    model.activity._tag === 'Saving' ? model.activity.policy : report

  return h.section
    .class('settings-section')
    .attr('aria-labelledby', 'storage-policy')
    .children(
      h.div
        .class('settings-section-header')
        .children(
          h.h2
            .class('settings-section-title')
            .attr('id', 'storage-policy')
            .children('Archived worktrees'),
          model.activity._tag === 'Saving' &&
            h.span.class('settings-row-detail').attr('role', 'status').children('Saving…'),
        ),
      h.div.class('settings-rows').children(
        settingsSelectRow(h, 'Automatic cleanup', Retention, {
          key: 'storage-retention',
          detail:
            'By default, eligible worktrees are removed immediately after archive. Choose Keep to turn off automatic cleanup.',
          open: model.open && !disabled,
          disabled,
          value: String(hours),
          items: periods,
          changedOpen: (open) => WorktreesPageMessage.ChangedMenu({ open }),
          picked: (value) =>
            WorktreesPageMessage.EditedPolicy({
              change: {
                hours: RetentionHours.literals.find((item) => String(item) === value) ?? hours,
              },
            }),
        }),
        switchRow(h, {
          id: 'storage-snapshots',
          title: 'Snapshot changes',
          detail:
            'Allow Harness to save local changes in a snapshot before cleanup. Ignored files are not protected.',
          checked: snapshotChanges,
          disabled,
          toggled: (checked) =>
            WorktreesPageMessage.EditedPolicy({ change: { snapshotChanges: checked } }),
        }),
      ),
    )
}

const failure = ({ reason, path }: Extract<Model['activity'], { _tag: 'Failed' }>) => {
  switch (reason) {
    case 'ReadOnly':
      return 'This workspace is read-only.'
    case 'DeletionChanged':
    case 'WorktreeConflict':
      return 'The worktree changed. Review the latest storage report before trying again.'
    default:
      return path !== null
        ? 'Could not confirm cleanup. Check the worktree and event history before trying again.'
        : 'Could not confirm the storage settings. Check the latest values and try again.'
  }
}

const writeError = (h: H, { activity }: Model, report: Report) => {
  if (activity._tag !== 'Failed') {
    return undefined
  }

  if (
    activity.path &&
    AsyncResult.isSuccess(report) &&
    report.value.entries.some((entry) => entry.path === activity.path)
  ) {
    return undefined
  }

  return h.p.class('settings-row-error').attr('role', 'alert').children(failure(activity))
}

const content = (h: H, model: Model, report: Report) => {
  const { activity } = model

  if (AsyncResult.isFailure(report)) {
    return h.p
      .class('settings-row-error')
      .attr('role', 'alert')
      .children('Could not load storage. Refresh to try again.')
  }

  if (!AsyncResult.isSuccess(report)) {
    return h.p.class('settings-status').attr('role', 'status').children('Checking storage…')
  }

  const disabled = busy(model) || report.waiting

  return [
    policySection(h, model, report.value, disabled || activity._tag === 'Reviewing'),
    ...storageUsage(h, report.value, {
      disabled,
      review: activity._tag === 'Reviewing' ? activity.target : null,
      cleaning: activity._tag === 'Cleaning' ? activity.path : null,
      error:
        activity._tag === 'Failed' ? { path: activity.path, message: failure(activity) } : null,
      requested: (target) => WorktreesPageMessage.RequestedCleanup({ target }),
      cancelled: WorktreesPageMessage.CancelledCleanup(),
      confirmed: (target) => WorktreesPageMessage.ConfirmedCleanup({ target }),
    }),
  ]
}

const idle = () => ({ open: false, activity: Activity.Idle() })

export const WorktreesPageNoDeps = Html.component({
  name: 'WorktreesPage',
  props: Schema.Struct({ live: Schema.Boolean, defaults: CheckoutDefaults }),
  model: WorktreesPageModel,
  message: WorktreesPageMessage,
  events: WorktreesPageEvents,
  restore: false,
  queries: {
    report: {
      query: GetStorage,
      args: ({ props }) => (props.live ? {} : undefined),
      restore: false,
      onChange: () => WorktreesPageMessage.ChangedReport(),
    },
  },
}).make({
  init: idle,
  update: {
    ToggledNewWorktree: ($, { newWorktree }) =>
      $.emit(
        WorktreesPageEvents.RequestedDefaults({ defaults: { ...$.props.defaults, newWorktree } }),
      ),
    ToggledFromRemote: ($, { fromRemote }) =>
      $.emit(
        WorktreesPageEvents.RequestedDefaults({ defaults: { ...$.props.defaults, fromRemote } }),
      ),
    ClickedRefresh: ($) =>
      !$.props.live || busy($.model) || $.queries.report.waiting
        ? $.model
        : $.evolve(idle()).run(RefreshStorage.make({})),
    ChangedReport: ($) =>
      $.model.activity._tag === 'Reviewing' ? idle() : $.evolve({ open: false }),
    ChangedMenu: ($, { open }) => $.evolve({ open }),
    EditedPolicy: ($, { change }) => {
      const report = currentReport($.model, $.props.live, $.queries.report)

      if (!report || $.model.activity._tag === 'Reviewing') {
        return $.model
      }

      const { hours, snapshotChanges } = report
      const policy = { hours, snapshotChanges, ...change }

      if (hours === policy.hours && snapshotChanges === policy.snapshotChanges) {
        return $.evolve({ open: false })
      }

      return $.evolve({ open: false, activity: Activity.Saving({ policy }) }).run(
        SetStoragePolicy.make(policy).pipe(Command.afterRefetch('1 minute'), receipt),
      )
    },
    RequestedCleanup: ($, { target }) => {
      const report = currentReport($.model, $.props.live, $.queries.report)

      return eligibleTarget(report, target) && $.model.activity._tag !== 'Reviewing'
        ? $.evolve({ open: false, activity: Activity.Reviewing({ target }) })
        : $.model
    },
    CancelledCleanup: ($) => ($.model.activity._tag === 'Reviewing' ? idle() : $.model),
    ConfirmedCleanup: ($, { target }) => {
      const { activity } = $.model
      const report = currentReport($.model, $.props.live, $.queries.report)

      if (
        activity._tag !== 'Reviewing' ||
        !sameTarget(activity.target, target) ||
        !eligibleTarget(report, target)
      ) {
        return $.model
      }

      return $.evolve({ activity: Activity.Cleaning({ path: target.path }) }).run(
        CleanWorktree.make(target).pipe(Command.afterRefetch('1 minute'), receipt),
      )
    },
    SucceededWrite: idle,
    FailedWrite: ($, { reason }) =>
      $.evolve({
        activity: Activity.Failed({
          reason,
          path: $.model.activity._tag === 'Cleaning' ? $.model.activity.path : null,
        }),
      }),
  },
  view: (h, model) => {
    const { live, defaults } = h.props
    const { report } = h.queries

    return h.div.class('settings-page storage-page').children(
      h.div.class('settings-section-header').children(
        h.h1.class('settings-title').children('Worktrees'),
        live &&
          h.button
            .class(buttonClass({ variant: 'ghost', size: 'xs' }))
            .attrs({
              type: 'button',
              'aria-label': 'Refresh storage',
              'aria-busy': `${report.waiting}`,
            })
            .disabled(report.waiting || busy(model))
            .on('click', WorktreesPageMessage.ClickedRefresh())
            .children(icon(h, 'retry'), report.waiting ? 'Refreshing…' : 'Refresh'),
      ),
      defaultsSection(h, defaults),
      live && writeError(h, model, report),
      live
        ? content(h, model, report)
        : h.p.class('settings-status').children('Cleanup and disk usage require a live workspace.'),
    )
  },
})

export const WorktreesPage = WorktreesPageNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(GetStorage.layer, SetStoragePolicy.layer, CleanWorktree.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)
