import { StandingOrders, standingOrdersLimit } from '@harness/contracts/captain'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Option, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { inputClass } from '#components/Input'

import { GetStandingOrders } from '../../queries/GetStandingOrders.ts'
import { captainFailureText } from '../../workspace/captain-failure.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import {
  KeepOrdersDraft,
  LoadOrdersDraft,
  OrdersDraft,
  OrdersDrafts,
  RefreshStandingOrders,
  SaveStandingOrders,
} from '../standing-orders.ts'
import { SettingSave } from './SettingSave.ts'

const StandingOrdersMessage = UiSchema.TaggedEnum({
  RestoredDraft: { draft: Schema.NullOr(OrdersDraft) },
  EditedOrders: { text: Schema.String },
  FailedKeep: {},
  KeptDraft: {},
  RequestedSave: {},
  SavedOrders: { sent: Schema.String, orders: StandingOrders },
  FailedSave: { reason: WorkspaceError.fields.reason },
  KeptText: {},
  LoadedSavedText: {},
  RequestedRead: {},
})

type H = Html.H<typeof StandingOrdersMessage.Type>

const StandingOrdersModel = Schema.Struct({
  draft: Schema.NullOr(OrdersDraft),
  save: SettingSave,
  unkept: Schema.Boolean,
})

type StandingOrdersModel = typeof StandingOrdersModel.Type

type OrdersResult = AsyncResult.AsyncResult<StandingOrders, WorkspaceError>

const counterStart = standingOrdersLimit * 0.9

const numbers = new Intl.NumberFormat('en-US')

const savedOrders = (orders: OrdersResult) => Option.getOrUndefined(AsyncResult.value(orders))

const isDirty = ({ draft }: StandingOrdersModel, saved: StandingOrders) =>
  draft !== null && draft.text !== saved.text

const isRefused = ({ save }: StandingOrdersModel) =>
  save._tag === 'Failed' && save.reason === 'StandingOrdersChanged'

const isConflicting = (model: StandingOrdersModel, saved: StandingOrders) =>
  model.save._tag !== 'Saving' &&
  isDirty(model, saved) &&
  (model.draft?.revision !== saved.revision || isRefused(model))

const newerOrders = ({ draft }: StandingOrdersModel, orders: OrdersResult) =>
  AsyncResult.isSuccess(orders) && draft !== null && orders.value.revision !== draft.revision
    ? orders.value
    : undefined

const settledOrders = (model: StandingOrdersModel, orders: OrdersResult) =>
  orders.waiting ? undefined : newerOrders(model, orders)

const editBase = (model: StandingOrdersModel, saved: StandingOrders) =>
  model.draft !== null && isDirty(model, saved) ? model.draft : saved

const canSave = (model: StandingOrdersModel, saved: StandingOrders, live: boolean) =>
  live &&
  model.save._tag !== 'Saving' &&
  isDirty(model, saved) &&
  !isConflicting(model, saved) &&
  (model.draft?.text.length ?? 0) <= standingOrdersLimit

const keepDraft = (project: string, draft: OrdersDraft | null) =>
  KeepOrdersDraft.make({ project, draft }).pipe(
    Command.match({
      onSuccess: () => StandingOrdersMessage.KeptDraft(),
      onFailure: () => StandingOrdersMessage.FailedKeep(),
    }),
  )

const saveText = (model: StandingOrdersModel, saved: StandingOrders) => {
  const { save } = model

  switch (save._tag) {
    case 'Saving':
      return 'Saving…'
    case 'Saved':
      return isDirty(model, saved) ? '' : 'Saved'
    default:
      return isDirty(model, saved) ? 'Not saved yet' : ''
  }
}

const unkeptText = 'Not saved. Leaving this page may lose your latest changes.'

const failureText = ({ save, unkept }: StandingOrdersModel) => {
  const failed =
    save._tag === 'Failed' &&
    captainFailureText(save.reason, 'Could not save the standing orders. Try again.')

  return [failed, unkept && unkeptText].filter(Boolean).join(' ') || undefined
}

const lengthText = (length: number) => {
  const limit = numbers.format(standingOrdersLimit)
  const over = length - standingOrdersLimit

  return over > 0
    ? `${numbers.format(over)} ${over === 1 ? 'character' : 'characters'} over the limit of ${limit}`
    : `${numbers.format(length)} of ${limit} characters`
}

const conflictChoice = (h: H, saved: StandingOrders, ready: boolean) => [
  h.details
    .class('dialog-files')
    .children(
      h.summary.children('Show saved orders'),
      h.p.class('standing-orders-saved').children(saved.text || 'Empty'),
    ),
  h.div.class('settings-row-control').children(
    h.button
      .class(buttonClass({ variant: 'secondary', size: 'xs' }))
      .attr('type', 'button')
      .disabled(!ready)
      .on('click', StandingOrdersMessage.LoadedSavedText())
      .children('Load saved orders'),
    h.button
      .class(buttonClass({ variant: 'ghost', size: 'xs' }))
      .attr('type', 'button')
      .disabled(!ready)
      .on('click', StandingOrdersMessage.KeptText())
      .children('Keep my text'),
  ),
]

const readFailure = (h: H, orders: OrdersResult, live: boolean) => {
  const failure = Option.getOrUndefined(AsyncResult.error(orders))

  if (failure === undefined) {
    return [
      h.p.class('settings-row-detail').attr('role', 'status').children('Loading standing orders…'),
    ]
  }

  return [
    h.p
      .class('settings-row-error')
      .attr('role', 'alert')
      .children(captainFailureText(failure.reason, 'Could not load the standing orders.')),
    h.div.class('settings-row-control').children(
      h.button
        .class(buttonClass({ variant: 'secondary', size: 'xs' }))
        .attr('type', 'button')
        .disabled(!live || orders.waiting)
        .on('click', StandingOrdersMessage.RequestedRead())
        .children('Try again'),
    ),
  ]
}

const conflict = (h: H, model: StandingOrdersModel, orders: OrdersResult, live: boolean) => {
  const newer = newerOrders(model, orders)
  const kept = model.unkept ? unkeptText : 'Your text is still here.'

  return h.div
    .class('standing-orders-conflict')
    .children(
      h.p
        .class('settings-row-error')
        .attr('role', 'alert')
        .children(`These orders changed elsewhere. ${kept}`),
      ...(newer ? conflictChoice(h, newer, live && !orders.waiting) : readFailure(h, orders, live)),
    )
}

const saveControls = (h: H, model: StandingOrdersModel, saved: StandingOrders, live: boolean) => {
  const failure = isDirty(model, saved) ? failureText(model) : undefined

  return h.div.class('settings-row-control').children(
    h.span
      .class(failure === undefined ? 'settings-row-detail' : 'settings-row-error')
      .attr('role', failure === undefined ? 'status' : 'alert')
      .children(failure ?? saveText(model, saved)),
    h.button
      .class(buttonClass({ variant: 'secondary', size: 'xs' }))
      .attrs({ type: 'button', 'aria-label': 'Save standing orders' })
      .disabled(!canSave(model, saved, live))
      .on('click', StandingOrdersMessage.RequestedSave())
      .children('Save'),
  )
}

const field = (h: H, model: StandingOrdersModel, orders: OrdersResult, live: boolean) => {
  const saved = savedOrders(orders)

  if (saved === undefined) {
    return readFailure(h, orders, live)
  }

  const text = model.draft?.text ?? saved.text
  const tooLong = text.length > standingOrdersLimit

  return [
    h.textarea
      .class(inputClass({}))
      .attrs({
        id: 'standing-orders',
        'aria-describedby': 'standing-orders-hint standing-orders-length',
        'aria-invalid': tooLong ? 'true' : undefined,
        readonly: live ? undefined : 'true',
      })
      .value(text)
      .on('input', ({ value }) => StandingOrdersMessage.EditedOrders({ text: value })),
    h.p
      .class(tooLong ? 'settings-row-error' : 'settings-row-detail')
      .attrs({ id: 'standing-orders-length', role: 'status' })
      .children(text.length >= counterStart ? lengthText(text.length) : ''),
    isConflicting(model, saved)
      ? conflict(h, model, orders, live)
      : saveControls(h, model, saved, live),
  ]
}

export const StandingOrdersFieldNoDeps = Html.component({
  name: 'StandingOrdersField',
  props: Schema.Struct({ project: Schema.NonEmptyString, live: Schema.Boolean }),
  model: StandingOrdersModel,
  message: StandingOrdersMessage,
  queries: {
    orders: {
      query: GetStandingOrders,
      args: ({ props }: { readonly props: { readonly project: string } }) => ({
        project: props.project,
      }),
    },
  },
}).make({
  init: ($) =>
    $.set({ draft: null, save: SettingSave.Idle(), unkept: false }).run(
      LoadOrdersDraft.make({ project: $.props.project }).pipe(
        Command.map((draft) => StandingOrdersMessage.RestoredDraft({ draft })),
      ),
    ),
  update: {
    RestoredDraft: ($, { draft }) => ($.model.draft === null ? $.evolve({ draft }) : $.model),
    EditedOrders: ($, { text }) => {
      const saved = savedOrders($.queries.orders)

      if (!$.props.live || saved === undefined) {
        return $.model
      }

      const { save } = $.model
      const saving = save._tag === 'Saving'
      const base = editBase($.model, saved)
      const draft = !saving && text === saved.text ? null : { text, revision: base.revision }
      const held = saving || (base !== saved && isRefused($.model))

      return $.evolve({ draft, save: held ? save : SettingSave.Idle() }).run(
        keepDraft($.props.project, draft),
      )
    },
    KeptDraft: ($) => $.evolve({ unkept: false }),
    FailedKeep: ($) => $.evolve({ unkept: true }),
    RequestedSave: ($) => {
      const { draft } = $.model
      const saved = savedOrders($.queries.orders)

      if (draft === null || saved === undefined || !canSave($.model, saved, $.props.live)) {
        return $.model
      }

      const { text } = draft

      return $.evolve({ save: SettingSave.Saving() }).run(
        SaveStandingOrders.make({ project: $.props.project, ...draft }).pipe(
          Command.match({
            onSuccess: (orders) => StandingOrdersMessage.SavedOrders({ sent: text, orders }),
            onFailure: ({ reason }) => StandingOrdersMessage.FailedSave({ reason }),
          }),
        ),
      )
    },
    SavedOrders: ($, { sent, orders }) => {
      const { draft } = $.model
      const later = draft !== null && draft.text !== sent

      const next = later ? { text: draft.text, revision: orders.revision } : null

      return $.evolve({
        draft: next,
        save: later ? SettingSave.Idle() : SettingSave.Saved(),
      }).run(keepDraft($.props.project, next))
    },
    FailedSave: ($, { reason }) => $.evolve({ save: SettingSave.Failed({ reason }) }),
    KeptText: ($) => {
      const { draft } = $.model
      const newer = settledOrders($.model, $.queries.orders)

      if (draft === null || newer === undefined) {
        return $.model
      }

      const next = { text: draft.text, revision: newer.revision }

      return $.evolve({ draft: next, save: SettingSave.Idle() }).run(
        keepDraft($.props.project, next),
      )
    },
    RequestedRead: ($) => $.run(RefreshStandingOrders.make({ project: $.props.project })),
    LoadedSavedText: ($) =>
      settledOrders($.model, $.queries.orders) === undefined
        ? $.model
        : $.evolve({ draft: null, save: SettingSave.Idle() }).run(keepDraft($.props.project, null)),
  },
  view: (h, model) =>
    h.div
      .class('settings-row standing-orders')
      .children(
        h.div
          .class('settings-row-text')
          .children(
            h.label
              .class('settings-row-title')
              .attr('for', 'standing-orders')
              .children('Standing orders'),
            h.p
              .class('settings-row-detail')
              .attr('id', 'standing-orders-hint')
              .children('Instructions for the captain and the threads that it starts.'),
          ),
        field(h, model, h.queries.orders, h.props.live),
      ),
})

export const StandingOrdersField = StandingOrdersFieldNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(GetStandingOrders.layer, SaveStandingOrders.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
      Layer.provideMerge(
        Layer.mergeAll(LoadOrdersDraft.layer, KeepOrdersDraft.layer).pipe(
          Layer.provide(OrdersDrafts.layer),
        ),
      ),
    ),
  ),
)
