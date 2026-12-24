import {
  CompletionMatch,
  CompletionPolicy,
  CompletionSettings,
} from '@harness/contracts/thread-lifecycle'
import type { CompletionDraft } from '@harness/contracts/thread-lifecycle'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { UiSchema } from 'effect/ui'

const { project, revision } = CompletionSettings.fields
const target = { project, revision }
const receipt = { project, operation: Schema.Natural }
const matches = Schema.Array(CompletionMatch)
const reason = WorkspaceError.fields.reason

const Form = Schema.Struct({
  ...target,
  inherit: Schema.Boolean,
  days: Schema.String,
  merged: Schema.Boolean,
  suggestClosed: Schema.Boolean,
})

export const Activity = UiSchema.TaggedEnum({
  Idle: {},
  Previewing: {},
  Previewed: { matches, page: Schema.Natural },
  Saving: {},
  Saved: {},
  Failed: { reason, saving: Schema.Boolean },
})

export const CompletionSectionProps = Schema.Struct({ project, live: Schema.Boolean })

export const CompletionSectionModel = Schema.Struct({
  operation: Schema.Natural,
  form: Schema.NullOr(Form),
  activity: Activity,
})

export const CompletionSectionMessage = UiSchema.TaggedEnum({
  EditedRule: {
    ...target,
    change: Schema.Union([
      Schema.Struct({ inherit: Schema.Boolean }),
      Schema.Struct({ days: Schema.String }),
      Schema.Struct({ merged: Schema.Boolean }),
      Schema.Struct({ suggestClosed: Schema.Boolean }),
    ]),
  },
  RequestedPreview: target,
  RequestedSave: target,
  ReceivedPreview: { ...receipt, matches },
  SavedPolicy: { ...receipt, settings: CompletionSettings },
  FailedRequest: { ...receipt, reason },
  PickedPage: { page: Schema.Natural },
  ClickedReload: { project },
})

const fields = ({ inactivityDays, merged, suggestClosed }: CompletionPolicy) => ({
  days: inactivityDays === null ? '' : String(inactivityDays),
  merged,
  suggestClosed,
})

export const completionForm = ({ project, revision, policy, inherited }: CompletionSettings) => ({
  project,
  revision,
  inherit: project !== null && policy === null,
  ...fields(policy ?? inherited),
})

const validDays = Schema.is(CompletionPolicy.fields.inactivityDays)

const draftFor = (form: typeof Form.Type): CompletionDraft | undefined => {
  const { project, revision, inherit, days, merged, suggestClosed } = form

  if (project !== null && inherit) {
    return { project, revision, policy: null }
  }

  const inactivityDays = days === '' ? null : Number(days)

  return /^\d*$/.test(days) && validDays(inactivityDays)
    ? { project, revision, policy: { inactivityDays, merged, suggestClosed } }
    : undefined
}

export const samePolicy = Schema.toEquivalence(CompletionSettings.fields.policy)

type Context = {
  readonly props: typeof CompletionSectionProps.Type
  readonly model: typeof CompletionSectionModel.Type
  readonly queries: {
    readonly completion: AsyncResult.AsyncResult<CompletionSettings, WorkspaceError>
  }
}

const scopedSettings = ({ props, queries: { completion } }: Context) =>
  AsyncResult.isSuccess(completion) && completion.value.project === props.project
    ? completion.value
    : undefined

const scopedForm = (context: Context) => {
  const { props, model } = context
  const settings = scopedSettings(context)
  const local = model.form?.project === props.project ? model.form : null
  const form = local ?? (settings && completionForm(settings))
  const shown = form?.inherit && settings ? fields(settings.inherited) : form

  return { settings, form, shown, activity: local ? model.activity : Activity.Idle() }
}

const availability = (
  { props, queries: { completion } }: Context,
  { settings, form, activity }: ReturnType<typeof scopedForm>,
) => {
  const saving = activity._tag === 'Saving'
  const waiting = completion.waiting || AsyncResult.isInitial(completion)

  const conflict =
    (activity._tag === 'Failed' && activity.reason === 'Busy') ||
    (settings !== undefined && form?.revision !== settings.revision)

  const disabled = !props.live || waiting || saving || !settings || conflict

  return { saving, waiting, conflict, disabled, loaded: settings !== undefined }
}

export const completionEditor = (context: Context) => {
  const scope = scopedForm(context)
  const { form, shown, activity, settings } = scope
  const access = availability(context, scope)
  const draft = form && draftFor(form)
  const dirty = settings !== undefined && (!draft || !samePolicy(draft.policy, settings.policy))
  const ready = !access.disabled && draft !== undefined

  return {
    form,
    shown,
    activity,
    draft,
    dirty,
    ...access,
    canPreview: ready && activity._tag !== 'Previewing',
    canSave: ready && dirty,
  }
}

export type CompletionEditor = ReturnType<typeof completionEditor>

export const currentEditor = (
  context: Context,
  target: Pick<CompletionDraft, 'project' | 'revision'>,
) => {
  const editor = completionEditor(context)

  return !editor.disabled &&
    editor.form?.project === target.project &&
    editor.form.revision === target.revision
    ? editor
    : undefined
}

export const currentRequest = (
  { model, props }: Context,
  { project, operation }: { readonly project: string | null; readonly operation: number },
) =>
  props.project === project &&
  model.form?.project === project &&
  model.operation === operation &&
  (model.activity._tag === 'Saving' || model.activity._tag === 'Previewing')
