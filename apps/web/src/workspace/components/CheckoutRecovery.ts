import { ThreadId } from '@harness/contracts/ids'
import {
  CheckoutFailure,
  CheckoutReport,
  RepairCheckout,
} from '@harness/contracts/workspace-repair'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { AlertDialog } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { inputClass } from '#components/Input'

import {
  accountGuidance,
  checkoutCopy,
  checkoutFailureText,
  repairableFailure,
} from '../checkout-failure.ts'
import { WorkspaceClient, workspaceFailure } from '../services/WorkspaceClient.ts'

export class CheckCheckout extends Command.Service<CheckCheckout>()('workspace/CheckCheckout', {
  args: { id: ThreadId },
  success: CheckoutReport,
  error: WorkspaceError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.GetCheckout(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export class ApplyCheckoutRepair extends Command.Service<ApplyCheckoutRepair>()(
  'workspace/ApplyCheckoutRepair',
  { args: RepairCheckout.fields, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.RepairCheckout(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

const Source = Schema.Literals(['Restore', 'Commit', 'Remote', 'Fetch', 'Reconnect'])

type Source = typeof Source.Type

const CheckoutRecoveryMessage = UiSchema.TaggedEnum({
  RequestedCheck: {},
  Checked: { report: CheckoutReport },
  PickedSource: { source: Source, revision: Schema.NonEmptyString },
  EditedPath: { path: Schema.String },
  CancelledRepair: {},
  ConfirmedRepair: { source: Source, revision: Schema.NonEmptyString },
  Repaired: {},
  Failed: { reason: WorkspaceError.fields.reason },
})

const CheckoutRecoveryModel = UiSchema.TaggedEnum({
  Checking: { initial: Schema.Boolean },
  Checked: { report: CheckoutReport },
  Reviewing: { report: CheckoutReport, source: Source, path: Schema.String },
  Repairing: { report: CheckoutReport, source: Source, path: Schema.String },
  Failed: { reason: WorkspaceError.fields.reason },
})

type Model = typeof CheckoutRecoveryModel.Type

type Review = Extract<Model, { readonly _tag: 'Reviewing' | 'Repairing' }>

type H = Html.H<typeof CheckoutRecoveryMessage.Type>

const check = (id: ThreadId) =>
  CheckCheckout.make({ id }).pipe(
    Command.match({
      onSuccess: (report) => CheckoutRecoveryMessage.Checked({ report }),
      onFailure: ({ reason }) => CheckoutRecoveryMessage.Failed({ reason }),
    }),
  )

const isMissing = (failure: CheckoutReport['failure']) =>
  failure === 'BranchMissing' || failure === 'WorktreeMissing'

const available = (report: CheckoutReport, source: Source) => {
  if (!repairableFailure(report.failure)) {
    return false
  }

  const missing = isMissing(report.failure)

  switch (source) {
    case 'Restore':
      return report.failure === 'WorktreeMissing'
    case 'Commit':
      return missing && report.head !== null
    case 'Remote':
      return missing && report.remote !== null
    case 'Fetch':
      return missing && report.fetchFrom !== undefined
    case 'Reconnect':
      return true
  }
}

const actionFor = ({ source, path }: Review): RepairCheckout['action'] | undefined => {
  if (source === 'Reconnect') {
    return path.startsWith('/') && !path.includes('\0') ? { _tag: source, path } : undefined
  }

  return { _tag: source }
}

const labels = {
  Restore: 'Restore worktree',
  Commit: 'Use commit',
  Remote: 'Use remote-tracking ref',
  Fetch: 'Fetch remote branch',
  Reconnect: 'Reconnect',
}

const descriptions = {
  Restore: 'Recreate the missing worktree. This may not recover uncommitted changes.',
  Commit:
    'Create a detached worktree at the recorded commit. Later commits and uncommitted changes may be missing.',
  Remote:
    'Create a detached worktree from the local remote-tracking ref only. This does not fetch and may omit newer or local changes.',
  Fetch:
    'Contact the configured remote to fetch this branch. Review the result before choosing a checkout. No message will be sent.',
  Reconnect:
    'Point this thread at an existing checkout or project from the same repository. Verify the folder and its contents first.',
}

const sourceDetail = (h: H, { source, report }: Review) => {
  switch (source) {
    case 'Commit':
      return h.p.children('Commit: ', report.head)
    case 'Fetch':
      return h.p.children('Remote: ', report.fetchFrom)
    case 'Remote':
      return h.p.children('Remote-tracking ref: ', report.remote)
    default:
      return undefined
  }
}

const repairDetails = (h: H, model: Review) => {
  const { source, report, path } = model

  return h.div.class('dialog-body').children(
    h.p.class('dialog-mono').children(report.path),
    report.project && h.p.children('Project: ', report.project),
    report.branch && h.p.children('Branch: ', report.branch),
    sourceDetail(h, model),
    source === 'Reconnect' &&
      report.alternate &&
      h.p.children('Possible match: ', report.alternate),
    source === 'Reconnect' &&
      h.label.class('checkout-path').children(
        'Absolute path on the server',
        h.input
          .class(inputClass({}))
          .attrs({
            type: 'text',
            placeholder: '/path/to/checkout',
            'aria-label': 'Absolute path on the server',
            autocomplete: 'off',
          })
          .value(path)
          .disabled(model._tag === 'Repairing')
          .on('input', ({ value }) => CheckoutRecoveryMessage.EditedPath({ path: value })),
        path !== '' &&
          !actionFor(model) &&
          h.span.class('dialog-note').children('Enter an absolute path starting with /.'),
      ),
  )
}

const confirmation = (h: H, model: Review) => {
  const { source, report } = model
  const pending = model._tag === 'Repairing'

  return AlertDialog(h, {
    key: 'confirm-repair',
    props: { open: true },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => CheckoutRecoveryMessage.CancelledRepair(),
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div.class('dialog-host').children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('dialog-backdrop')),
          dialog.viewport(h.div.class('dialog-viewport checkout-viewport')).children(
            dialog.popup(h.div.class('dialog')).children(
              h.div
                .class('dialog-header')
                .children(
                  dialog.title(h.h2.class('dialog-title')).children(labels[source] + '?'),
                  dialog
                    .description(h.p.class('dialog-description'))
                    .children(descriptions[source]),
                ),
              repairDetails(h, model),
              h.div.class('dialog-footer').children(
                h.div.attr('role', 'status').children(pending && 'Applying repair…'),
                h.div.class('dialog-actions').children(
                  dialog
                    .initialFocus(dialog.close(h.button.class(buttonClass({ variant: 'ghost' }))))
                    .disabled(pending)
                    .children('Cancel'),
                  h.button
                    .class(buttonClass({}))
                    .attr('type', 'button')
                    .disabled(pending || !actionFor(model))
                    .on(
                      'click',
                      CheckoutRecoveryMessage.ConfirmedRepair({
                        source,
                        revision: report.revision,
                      }),
                    )
                    .children('Confirm ', source.toLowerCase()),
                ),
              ),
            ),
          ),
        ),
      ),
  })
}

const failureCopy = new Map<WorkspaceError['reason'], string>([
  ['InvalidAccount', accountGuidance],
  ['NotFound', 'The thread or checkout could not be found.'],
  ['InvalidInput', 'Check the path and confirm it belongs to the same repository.'],
  ['Unauthorized', 'Unlock Harness again to check the checkout.'],
  ['ReadOnly', 'This workspace is read-only.'],
  ['Busy', 'The checkout is busy or has changed. Check again before retrying.'],
  ['OpenRun', 'Stop the active run before changing the checkout.'],
  ['UncommittedChanges', 'Review uncommitted changes before changing the checkout.'],
  ['BranchNameConflict', 'That branch name conflicts with an existing branch.'],
])

const status = (model: Model, failure: CheckoutFailure) => {
  if (model._tag === 'Checking') {
    return model.initial
      ? `${checkoutCopy[failure]} Checking the checkout…`
      : 'Checking the checkout…'
  }

  if (model._tag === 'Failed') {
    return (
      checkoutFailureText(model.reason) ??
      failureCopy.get(model.reason) ??
      'Could not confirm the checkout. Check again before retrying.'
    )
  }

  if (model.report.failure !== null) {
    return checkoutCopy[model.report.failure]
  }

  if (failure === 'InsufficientDiskSpace' || failure === 'PermissionDenied') {
    return `Last attempt: ${checkoutCopy[failure]} Retry when ready.`
  }

  return 'No checkout issue reported now. Review the folder and retry when ready.'
}

const recoveryActions = (
  h: H,
  model: Model,
  report: CheckoutReport | undefined,
  pending: boolean,
) =>
  h.div.class('checkout-actions').children(
    h.button
      .class(buttonClass({ variant: 'ghost', size: 'xs' }))
      .attr('type', 'button')
      .disabled(pending)
      .on('click', CheckoutRecoveryMessage.RequestedCheck())
      .children('Check again'),
    report &&
      Source.literals
        .filter((source) => available(report, source))
        .map((source) =>
          h.button
            .key(source)
            .class(buttonClass({ variant: 'secondary', size: 'xs' }))
            .attr('type', 'button')
            .disabled(model._tag !== 'Checked')
            .on(
              'click',
              CheckoutRecoveryMessage.PickedSource({ source, revision: report.revision }),
            )
            .children(labels[source]),
        ),
  )

const recoveryView = (h: H, model: Model, failure: CheckoutFailure) => {
  const report = 'report' in model ? model.report : undefined
  const pending = model._tag === 'Checking' || model._tag === 'Repairing'
  const reason = model._tag === 'Failed' ? model.reason : report?.failure

  if (reason === 'ModelUnavailable') {
    return h.p.attr('role', 'alert').children(checkoutCopy.ModelUnavailable)
  }

  return h.div
    .class('checkout-status')
    .children(
      h.p
        .attr('role', pending || reason === null ? 'status' : 'alert')
        .children(status(model, failure)),
      report && h.p.class('dialog-mono').children(report.path),
      recoveryActions(h, model, report, pending),
      'source' in model && confirmation(h, model),
    )
}

export const CheckoutRecoveryNoDeps = Html.component({
  name: 'CheckoutRecovery',
  props: Schema.Struct({ id: ThreadId, failure: CheckoutFailure }),
  model: CheckoutRecoveryModel,
  message: CheckoutRecoveryMessage,
}).make({
  init: ($) => $.set(CheckoutRecoveryModel.Checking({ initial: true })).run(check($.props.id)),
  update: {
    RequestedCheck: ($) =>
      $.model._tag === 'Checked' || $.model._tag === 'Failed'
        ? $.set(CheckoutRecoveryModel.Checking({ initial: false })).run(check($.props.id))
        : $.model,
    Checked: ($, { report }) =>
      report.id === $.props.id
        ? CheckoutRecoveryModel.Checked({ report })
        : CheckoutRecoveryModel.Failed({ reason: 'Unavailable' }),
    PickedSource: ($, { source, revision }) => {
      if ($.model._tag !== 'Checked') {
        return $.model
      }

      const { report } = $.model

      return report.id === $.props.id && report.revision === revision && available(report, source)
        ? CheckoutRecoveryModel.Reviewing({ report, source, path: report.alternate ?? '' })
        : $.model
    },
    EditedPath: ($, { path }) =>
      $.model._tag === 'Reviewing' && $.model.source === 'Reconnect'
        ? { ...$.model, path }
        : $.model,
    CancelledRepair: ($) =>
      $.model._tag === 'Reviewing'
        ? CheckoutRecoveryModel.Checked({ report: $.model.report })
        : $.model,
    ConfirmedRepair: ($, { revision, source }) => {
      const model = $.model

      if (
        model._tag !== 'Reviewing' ||
        source !== model.source ||
        revision !== model.report.revision ||
        model.report.id !== $.props.id
      ) {
        return model
      }

      const action = actionFor(model)

      if (!action) {
        return model
      }

      return $.set(
        CheckoutRecoveryModel.Repairing({ report: model.report, source, path: model.path }),
      ).run(
        ApplyCheckoutRepair.make({ id: $.props.id, revision, action }).pipe(
          Command.match({
            onFailure: ({ reason }) => CheckoutRecoveryMessage.Failed({ reason }),
            onSuccess: () => CheckoutRecoveryMessage.Repaired(),
          }),
        ),
      )
    },
    Repaired: ($) =>
      $.set(CheckoutRecoveryModel.Checking({ initial: false })).run(check($.props.id)),
    Failed: (_, { reason }) => CheckoutRecoveryModel.Failed({ reason }),
  },
  view: (h, model) => recoveryView(h, model, h.props.failure),
})

const CheckoutRecovery = CheckoutRecoveryNoDeps.pipe(
  Component.provide(
    Layer.merge(CheckCheckout.layer, ApplyCheckoutRepair.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)

export const checkoutRecovery = <M>(h: Html.H<M>, id: ThreadId, reason: string | null) => {
  const failure = repairableFailure(reason)

  return (
    failure &&
    h.div
      .class('checkout-recovery')
      .attrs({ role: 'group', 'aria-label': 'Checkout recovery' })
      .children(CheckoutRecovery(h, { key: JSON.stringify([id, failure]), props: { id, failure } }))
  )
}
