import { ThreadId } from '@harness/contracts/ids'
import {
  DecisionScope,
  DecisionUpdate,
  ProjectDecisions,
} from '@harness/contracts/project-decisions'
import type { ProjectDecision } from '@harness/contracts/project-decisions'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema, Stream } from 'effect'
import { Command, Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { decisionCondition, decisionIndex } from '../decision-index.ts'
import { DecisionWatch } from '../services/DecisionWatch.ts'
import { requireServerSupport, WorkspaceClient } from '../services/WorkspaceClient.ts'

export class SaveDecision extends Command.Service<SaveDecision>()('workspace/SaveDecision', {
  args: DecisionUpdate.fields,
  success: ProjectDecisions,
  error: WorkspaceError,
  mode: 'queue',
  group: ['project'],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => requireServerSupport(client.UpdateProjectDecisions(request)),
    ),
  )
}

const Snapshot = Schema.NullOr(ProjectDecisions)
const Failure = Schema.Struct({ request: DecisionUpdate, reason: WorkspaceError.fields.reason })

const ThreadDecisionsProps = Schema.Struct({
  scope: Schema.NullOr(DecisionScope),
  live: Schema.Boolean,
  room: Schema.NullOr(Schema.Natural),
})

const ThreadDecisionsModel = Schema.Struct({
  view: Snapshot,
  pending: Schema.NullOr(DecisionUpdate),
  failure: Schema.NullOr(Failure),
  replaced: Schema.NullOr(Schema.String),
  acknowledged: Schema.Array(Schema.Natural),
  serial: Schema.Natural,
  refresh: Schema.Natural,
  refreshing: Schema.Boolean,
})

export const ThreadDecisionsMessage = UiSchema.TaggedEnum({
  ChangedScope: {},
  LostConnection: {},
  ReceivedDecisions: { view: Snapshot },
  RequestedChange: { request: DecisionUpdate },
  SavedDecision: { serial: Schema.Natural, view: ProjectDecisions },
  FailedSave: { serial: Schema.Natural, reason: WorkspaceError.fields.reason },
  RequestedReference: { number: Schema.Natural },
  RequestedSource: { id: ThreadId },
})

const ThreadDecisionsEvents = UiSchema.TaggedEnum({
  RequestedReference: { ...DecisionScope.fields, text: Schema.NonEmptyString },
  RequestedSource: { id: ThreadId, from: ThreadId },
})

const belongsTo = (scope: DecisionScope | null, view: DecisionScope) =>
  scope?.thread === view.thread && scope.project === view.project

const current = (
  props: typeof ThreadDecisionsProps.Type,
  model: typeof ThreadDecisionsModel.Type,
) => (model.view && belongsTo(props.scope, model.view) ? model.view : null)

const visible = (view: ProjectDecisions | null) =>
  view?.observer.enabled && view.permitted ? view : null

const withoutNotices = (view: ProjectDecisions, acknowledged: ReadonlyArray<number>) =>
  view.notices
    ? { ...view, notices: view.notices.filter(({ number }) => !acknowledged.includes(number)) }
    : view

const confirmedView = (
  previous: ProjectDecisions,
  saved: ProjectDecisions,
  change: DecisionUpdate['change'],
) => {
  if (change._tag === 'Dismiss') {
    return previous.proposal?.id === change.id ? { ...previous, proposal: null } : previous
  }

  if (change._tag === 'Acknowledge') {
    return withoutNotices(previous, [change.number])
  }

  return saved
}

const editable = (
  { proposal, decisions, notices }: ProjectDecisions,
  { change, thread }: DecisionUpdate,
) => {
  switch (change._tag) {
    case 'Accept':
    case 'Dismiss':
      return proposal?.id === change.id && proposal.source.thread === thread
    case 'Acknowledge':
      return notices?.some(({ number }) => number === change.number)
    case 'Forget':
      return decisions.some(({ number, retired }) => number === change.number && retired)
    case 'Replace':
    case 'Retire':
      return decisions.some(({ number, retired }) => number === change.number && !retired)
  }
}

export const decisionReference = (item: ProjectDecision) => {
  const condition = decisionCondition(item)
  const reference = `About D${item.number}: “${item.choice}”\n`

  return condition ? `${reference}${condition}\n` : reference
}

const fresh = {
  view: null,
  pending: null,
  failure: null,
  replaced: null,
  acknowledged: [],
  refreshing: false,
}

const watchDecisions = (
  { scope, live }: typeof ThreadDecisionsProps.Type,
  { view, refresh }: typeof ThreadDecisionsModel.Type,
) => {
  const reset = ThreadDecisionsMessage.ChangedScope()

  if (!scope) {
    return view !== null && Subscription.make('closed-decisions', Stream.make(reset))
  }

  return (
    live &&
    Subscription.make('project-decisions', [scope.project, scope.thread, refresh], () =>
      Stream.unwrap(Effect.map(DecisionWatch, (watch) => watch(scope))).pipe(
        Stream.map((snapshot) => ThreadDecisionsMessage.ReceivedDecisions({ view: snapshot })),
        Stream.catch(() => Stream.make(ThreadDecisionsMessage.ReceivedDecisions({ view: null }))),
        Stream.prepend(view && !belongsTo(scope, view) ? [reset] : []),
      ),
    )
  )
}

export const ThreadDecisions = Html.component({
  name: 'ThreadDecisions',
  props: ThreadDecisionsProps,
  model: ThreadDecisionsModel,
  message: ThreadDecisionsMessage,
  events: ThreadDecisionsEvents,
  restore: false,
  shares: {
    schema: Schema.Struct({
      ...ThreadDecisionsModel.fields,
      live: ThreadDecisionsProps.fields.live,
      room: ThreadDecisionsProps.fields.room,
    }),
    value: ({ props, model }) => ({
      ...model,
      view: current(props, model),
      live: props.live,
      room: props.room,
    }),
    receives: ['RequestedChange', 'RequestedReference', 'RequestedSource'],
  },
}).make({
  init: () => ({ ...fresh, serial: 0, refresh: 0 }),
  subscriptions: ({ props, model }) => [watchDecisions(props, model)],
  onPropsChange: ({ live }, previous) =>
    previous.live && !live ? ThreadDecisionsMessage.LostConnection() : undefined,
  update: {
    LostConnection: ($) => (current($.props, $.model) ? $.evolve({ refreshing: true }) : $.model),
    ChangedScope: ($) => (current($.props, $.model) ? $.model : $.evolve(fresh)),
    ReceivedDecisions: ($, { view }) => {
      if (view && !belongsTo($.props.scope, view)) {
        return $.model
      }

      const snapshot = visible(view)

      if (!snapshot) {
        return $.evolve(fresh)
      }

      if (snapshot.version === $.model.replaced) {
        return $.model
      }

      return $.evolve({
        view: withoutNotices(snapshot, $.model.acknowledged),
        refreshing: false,
        replaced: null,
      })
    },
    RequestedChange: ($, { request }) => {
      const view = current($.props, $.model)

      if (
        !view ||
        !$.props.live ||
        $.model.pending ||
        $.model.refreshing ||
        !belongsTo($.props.scope, request) ||
        request.version !== view.version ||
        !editable(view, request)
      ) {
        return $.model
      }

      const serial = $.model.serial + 1

      return $.evolve({ pending: request, serial, failure: null }).run(
        SaveDecision.make(request).pipe(
          Command.match({
            onSuccess: (next) => ThreadDecisionsMessage.SavedDecision({ serial, view: next }),
            onFailure: ({ reason }) => ThreadDecisionsMessage.FailedSave({ serial, reason }),
          }),
        ),
      )
    },
    SavedDecision: ($, { serial, view }) => {
      const previous = current($.props, $.model)
      const request = $.model.pending

      if (!previous || !request || serial !== $.model.serial) {
        return $.model
      }

      if (previous.version !== request.version || !belongsTo($.props.scope, view)) {
        return $.evolve({ pending: null })
      }

      return $.evolve({
        pending: null,
        view: visible(confirmedView(previous, view, request.change)),
        replaced: request.version === view.version ? null : request.version,
        acknowledged: (numbers) =>
          request.change._tag === 'Acknowledge' ? [...numbers, request.change.number] : numbers,
      })
    },
    FailedSave: ($, { serial, reason }) => {
      const request = $.model.pending

      if (!request || !belongsTo($.props.scope, request) || serial !== $.model.serial) {
        return $.model
      }

      const conflicted = reason === 'Busy'

      return $.evolve({
        pending: null,
        failure: { request, reason },
        refreshing: (waiting) => waiting || conflicted,
        refresh: (attempt) => (conflicted ? attempt + 1 : attempt),
      })
    },
    RequestedReference: ($, { number }) => {
      const { scope, room } = $.props
      const view = current($.props, $.model)
      const decision = view && decisionIndex(view).numbered.get(number)
      const text = decision && decisionReference(decision)

      return scope && text && room !== null && text.length <= room
        ? $.emit(ThreadDecisionsEvents.RequestedReference({ ...scope, text }))
        : $.model
    },
    RequestedSource: ($, { id }) => {
      const view = current($.props, $.model)

      return view?.thread && view.decisions.some(({ source }) => source?.thread === id)
        ? $.emit(ThreadDecisionsEvents.RequestedSource({ id, from: view.thread }))
        : $.model
    },
  },
  parts: ({ props }, model) => ({ decisions: current(props, model) }),
})
