import {
  CompletionDraft,
  CompletionMatch,
  CompletionSettings,
} from '@harness/contracts/thread-lifecycle'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { Command, Component } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { WorkspaceClient, workspaceFailure } from '../../workspace/services/WorkspaceClient.ts'
import {
  Activity,
  completionEditor,
  completionForm,
  CompletionSectionMessage as Message,
  CompletionSectionModel,
  CompletionSectionProps,
  currentEditor,
  currentRequest,
  samePolicy,
} from '../completion-policy.ts'
import { GetCompletionPolicy } from '../GetCompletionPolicy.ts'
import { completionRules } from './CompletionRules.ts'

export class PreviewCompletion extends Command.Service<PreviewCompletion>()(
  'settings/PreviewCompletion',
  {
    args: CompletionDraft.fields,
    success: Schema.Array(CompletionMatch),
    error: WorkspaceError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (draft) => client.PreviewCompletion(draft).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

const confirmed = (settings: CompletionSettings, draft: CompletionDraft) =>
  settings.project === draft.project && samePolicy(settings.policy, draft.policy)

export class SetCompletionPolicy extends Command.Service<SetCompletionPolicy>()(
  'settings/SetCompletionPolicy',
  {
    args: CompletionDraft.fields,
    success: CompletionSettings,
    error: WorkspaceError,
    invalidates: () => [GetCompletionPolicy],
    writes: (settings, draft) =>
      confirmed(settings, draft)
        ? [GetCompletionPolicy.set({ project: draft.project }, settings)]
        : [],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (draft) => client.SetCompletionPolicy(draft).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

const ReloadCompletion = Command.make(
  'settings/ReloadCompletion',
  { args: { project: CompletionSettings.fields.project } },
  (args) => GetCompletionPolicy.invalidate(args).pipe(Effect.as(Component.noop)),
)

export const CompletionSectionNoDeps = Html.component({
  name: 'CompletionSection',
  props: CompletionSectionProps,
  model: CompletionSectionModel,
  message: Message,
  restore: false,
  queries: {
    completion: {
      query: GetCompletionPolicy,
      args: ({ props }) => ({ project: props.project }),
      dropPrevious: true,
      restore: false,
    },
  },
}).make({
  init: () => ({ operation: 0, form: null, activity: Activity.Idle() }),
  update: {
    EditedRule: ($, edit) => {
      const form = currentEditor($, edit)?.form

      if (
        !form ||
        (form.inherit && !('inherit' in edit.change)) ||
        (form.project === null && 'inherit' in edit.change)
      ) {
        return $.model
      }

      return $.evolve({ form: { ...form, ...edit.change }, activity: Activity.Idle() })
    },
    RequestedPreview: ($, target) => {
      const editor = currentEditor($, target)

      if (!editor?.canPreview || !editor.form || !editor.draft) {
        return $.model
      }

      const receipt = { project: target.project, operation: $.model.operation + 1 }

      return $.evolve({
        form: editor.form,
        operation: receipt.operation,
        activity: Activity.Previewing(),
      }).run(
        PreviewCompletion.make(editor.draft).pipe(
          Command.match({
            onSuccess: (matches) => Message.ReceivedPreview({ ...receipt, matches }),
            onFailure: ({ reason }) => Message.FailedRequest({ ...receipt, reason }),
          }),
        ),
      )
    },
    ReceivedPreview: ($, result) =>
      currentRequest($, result) && $.model.activity._tag === 'Previewing'
        ? $.evolve({ activity: Activity.Previewed({ matches: result.matches, page: 0 }) })
        : $.model,
    PickedPage: ($, { page }) => {
      const { activity } = completionEditor($)

      return activity._tag === 'Previewed' ? $.evolve({ activity: { ...activity, page } }) : $.model
    },
    RequestedSave: ($, target) => {
      const editor = currentEditor($, target)

      if (!editor?.canSave || !editor.draft) {
        return $.model
      }

      const receipt = { project: target.project, operation: $.model.operation + 1 }
      const draft = editor.draft

      return $.evolve({ operation: receipt.operation, activity: Activity.Saving() }).run(
        SetCompletionPolicy.make(draft).pipe(
          Command.match({
            onSuccess: (settings) =>
              confirmed(settings, draft)
                ? Message.SavedPolicy({ ...receipt, settings })
                : Message.FailedRequest({ ...receipt, reason: 'Unavailable' }),
            onFailure: ({ reason }) => Message.FailedRequest({ ...receipt, reason }),
          }),
        ),
      )
    },
    SavedPolicy: ($, result) =>
      currentRequest($, result) && $.model.activity._tag === 'Saving'
        ? $.evolve({
            form: completionForm(result.settings),
            activity: Activity.Saved(),
          })
        : $.model,
    FailedRequest: ($, result) =>
      currentRequest($, result)
        ? $.evolve({
            activity: Activity.Failed({
              reason: result.reason,
              saving: $.model.activity._tag === 'Saving',
            }),
          })
        : $.model,
    ClickedReload: ($, { project }) => {
      const { saving, waiting } = completionEditor($)

      return saving || waiting || project !== $.props.project
        ? $.model
        : $.evolve({ form: null, activity: Activity.Idle() }).run(
            ReloadCompletion.make({ project }),
          )
    },
  },
  view: (h, model) =>
    completionRules(h, h.props, completionEditor({ props: h.props, queries: h.queries, model })),
})

export const CompletionSection = CompletionSectionNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      GetCompletionPolicy.layer,
      SetCompletionPolicy.layer,
      PreviewCompletion.layer,
    ).pipe(Layer.provide(WorkspaceClient.layer)),
  ),
)
