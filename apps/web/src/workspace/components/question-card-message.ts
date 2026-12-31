import { InputId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'

import { DecisionConsent } from '../question-draft.ts'

export const pickedOnBoard = { question: Schema.Number, label: Schema.String }

export const QuestionCardMessage = UiSchema.TaggedEnum({
  PickedTab: { index: Schema.Number },
  PickedOption: { label: Schema.String },
  PickedOnBoard: pickedOnBoard,
  ChangedDecisionContext: {},
  ToggledDecision: { index: Schema.Natural, consent: DecisionConsent, checked: Schema.Boolean },
  DiscardedDecision: { index: Schema.Natural, consent: DecisionConsent },
  PressedAnswerOnly: { newInputId: InputId },
  EditedText: { text: Schema.String },
  PressedDigit: { digit: Schema.Number },
  PointedOption: { label: Schema.String },
  ToggledPreviewPanel: {},
  PressedPrimary: { newInputId: InputId },
  PressedDismiss: { newInputId: InputId },
  SettledAnswer: {
    inputId: InputId,
    failure: Schema.NullOr(WorkspaceError.fields.reason),
    withDecisions: Schema.Boolean,
  },
})

export const freshInputId = () => InputId.make(crypto.randomUUID())

export const digitMessage = ({
  key,
  editable,
  ctrl,
  meta,
  alt,
  composing,
}: {
  readonly key: string
  readonly editable: boolean
  readonly ctrl: boolean
  readonly meta: boolean
  readonly alt: boolean
  readonly composing: boolean
}) =>
  !editable && !ctrl && !meta && !alt && !composing && /^[1-9]$/u.test(key)
    ? QuestionCardMessage.PressedDigit({ digit: Number(key) })
    : undefined
