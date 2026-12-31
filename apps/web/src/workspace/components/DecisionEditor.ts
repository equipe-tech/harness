import {
  DecisionProposal,
  DecisionText,
  ProjectDecision,
} from '@harness/contracts/project-decisions'
import type { DecisionUpdate } from '@harness/contracts/project-decisions'
import { Effect, Schema } from 'effect'
import { Component, Mount, UiSchema } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { inputClass } from '#components/Input'

import { approval } from '../decision-index.ts'
import type { ThreadDecisions } from './ThreadDecisions.ts'

export const DecisionItem = Schema.Union([DecisionProposal, ProjectDecision])

export type DecisionItem = typeof DecisionItem.Type

export const DecisionEdit = Schema.Struct({
  version: Schema.String,
  retire: Schema.Boolean,
  choice: Schema.String,
  instead: Schema.String,
  why: Schema.String,
  appliesWhen: Schema.optionalKey(Schema.String),
})

export type DecisionEdit = typeof DecisionEdit.Type

const TextField = Schema.Literals(['choice', 'instead', 'why', 'appliesWhen'])

export const DecisionRowMessage = UiSchema.TaggedEnum({
  ToggledDetails: {},
  StartedEdit: { retire: Schema.Boolean },
  ChangedText: { field: TextField, value: Schema.String },
  CancelledEdit: {},
  SubmittedChange: { dismiss: Schema.Boolean, version: Schema.String },
  ClickedReference: {},
  ClickedOrigin: {},
})

export type DecisionHtml = Html.H<typeof DecisionRowMessage.Type>

export type DecisionSession = Component.Shared.Value<typeof ThreadDecisions>

const textOf = ({
  choice,
  instead,
  why,
  appliesWhen,
}: DecisionText | DecisionEdit): DecisionText => {
  const text = {
    choice: choice.trim(),
    instead: instead?.trim() || null,
    why: why?.trim() || null,
  }

  return appliesWhen === undefined ? text : { ...text, appliesWhen: appliesWhen?.trim() || null }
}

const isText = Schema.is(DecisionText)
const sameText = Schema.toEquivalence(DecisionText)

const manualChange = (
  item: ProjectDecision,
  edit: DecisionEdit | null,
  text: DecisionText,
): DecisionUpdate['change'] | undefined => {
  if (!edit || (item.retired && !edit.retire)) {
    return
  }

  if (edit.retire) {
    return { _tag: item.retired ? 'Forget' : 'Retire', number: item.number }
  }

  const unchanged = sameText(
    { ...textOf(item), appliesWhen: item.appliesWhen ?? null },
    { ...text, appliesWhen: text.appliesWhen ?? null },
  )

  return unchanged ? undefined : { _tag: 'Replace', number: item.number, text }
}

export const changeFor = (
  item: DecisionItem,
  edit: DecisionEdit | null,
  dismiss: boolean,
): DecisionUpdate['change'] | undefined => {
  const text = textOf(edit ?? item)

  if ('id' in item && dismiss) {
    return { _tag: 'Dismiss', id: item.id }
  }

  if (dismiss || !isText(text)) {
    return
  }

  return 'id' in item ? { _tag: 'Accept', id: item.id, text } : manualChange(item, edit, text)
}

export const decisionAction = (
  h: DecisionHtml,
  label: string,
  clicked: typeof DecisionRowMessage.Type,
  disabled: boolean,
  variant: 'primary' | 'secondary' | 'ghost' | 'destructive' = 'secondary',
  size: 'xs' | 'md' = 'xs',
) =>
  h.button
    .class(size === 'xs' ? buttonClass({ size, variant }) : buttonClass({ variant }))
    .attr('type', 'button')
    .disabled(disabled)
    .on('click', clicked)
    .children(label)

const FocusChoice = Mount.make('FocusDecisionChoice', {}, (input: HTMLTextAreaElement) =>
  Effect.sync(() => {
    input.focus?.()

    input.closest?.('.decision-editor')?.scrollIntoView?.({ block: 'nearest' })

    return Component.noop
  }),
)

const field = (
  h: DecisionHtml,
  label: string,
  name: typeof TextField.Type,
  edit: DecisionEdit,
  busy: boolean,
) => {
  const input = h.textarea
    .class(inputClass({ size: 'sm' }))
    .attrs({ 'aria-label': label, rows: '1', maxlength: '320' })
    .value(edit[name] ?? '')
    .disabled(busy)
    .on('input', ({ value }) => DecisionRowMessage.ChangedText({ field: name, value }))

  return h.label.children(label, name === 'choice' ? input.onMount(FocusChoice({})) : input)
}

export const decisionFields = (h: DecisionHtml, edit: DecisionEdit, busy: boolean) => [
  field(h, 'Decision', 'choice', edit, busy),
  field(h, 'Applies when', 'appliesWhen', edit, busy),
  field(h, 'Instead of', 'instead', edit, busy),
  field(h, 'Why', 'why', edit, busy),
]

export const editState = (item: DecisionItem, edit: DecisionEdit, session: DecisionSession) => {
  const busy = session.pending !== null || session.refreshing
  const stale = edit.version !== session.view?.version

  return {
    busy,
    saving: session.pending !== null,
    stale,
    disabled: stale || busy || !changeFor(item, edit, false),
  }
}

type Key = {
  readonly key: string
  readonly composing: boolean
  readonly meta: boolean
  readonly ctrl: boolean
}

export const editKeys =
  ({ busy }: ReturnType<typeof editState>, version: string) =>
  ({ key, composing, meta, ctrl }: Key) => {
    if (busy || composing) {
      return
    }

    if (key === 'Escape') {
      return DecisionRowMessage.CancelledEdit()
    }

    return key === 'Enter' && (meta || ctrl)
      ? DecisionRowMessage.SubmittedChange({ version, dismiss: false })
      : undefined
  }

export const staleEdit = (h: DecisionHtml) =>
  h.p.attr('role', 'alert').children('Decisions changed. Cancel to review the latest version.')

const editAction = (item: DecisionItem, edit: DecisionEdit) => {
  const forgetting = 'retired' in item && item.retired
  const verb = forgetting ? 'Forget' : 'Retire'
  const label = 'id' in item ? approval(item) : `${edit.retire ? verb : 'Replace'} D${item.number}`

  return { label, forgetting }
}

export const decisionEditor = (
  h: DecisionHtml,
  item: DecisionItem,
  edit: DecisionEdit,
  session: DecisionSession,
) => {
  const state = editState(item, edit, session)
  const { label, forgetting } = editAction(item, edit)

  return h.div
    .class('decision-editor')
    .on('keydown', editKeys(state, edit.version), { preventDefault: true })
    .children(
      edit.retire
        ? h.p.children(
            forgetting
              ? 'Permanently delete this decision from the project?'
              : 'Retire this decision for the whole project?',
          )
        : decisionFields(h, edit, state.saving),
      state.stale && staleEdit(h),
      h.div
        .class('decision-actions')
        .children(
          decisionAction(
            h,
            label,
            DecisionRowMessage.SubmittedChange({ version: edit.version, dismiss: false }),
            state.disabled,
            edit.retire ? 'destructive' : 'primary',
          ),
          decisionAction(h, 'Cancel', DecisionRowMessage.CancelledEdit(), state.busy, 'ghost'),
        ),
    )
}

const forItem = (item: DecisionItem, { change }: DecisionUpdate) =>
  'id' in item
    ? 'id' in change && change.id === item.id
    : 'number' in change && change._tag !== 'Acknowledge' && change.number === item.number

export const decisionFeedback = (
  h: DecisionHtml,
  item: DecisionItem,
  { failure, pending, refreshing, view }: DecisionSession,
  edit: DecisionEdit | null,
) => {
  if (edit && edit.version !== view?.version) {
    return
  }

  if (pending && forItem(item, pending)) {
    return h.p.attr('role', 'status').children('Saving…')
  }

  if (!failure || !forItem(item, failure.request)) {
    return
  }

  if (refreshing) {
    return h.p.attr('role', 'status').children('Refreshing decisions…')
  }

  return h.p.attr('role', 'alert').children(saveError(failure.reason))
}

const saveError = (reason: NonNullable<DecisionSession['failure']>['reason']) => {
  switch (reason) {
    case 'Busy':
      return 'Decisions changed. Review the latest version.'
    case 'ServerOutdated':
      return 'The Harness server is older than this page. Update it, then try again.'
    default:
      return 'Could not save this change. Try again.'
  }
}
