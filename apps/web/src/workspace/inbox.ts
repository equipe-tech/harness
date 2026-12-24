import { InputId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { Arrival } from './arrival-focus.ts'
import { AnswerDraft } from './question-draft.ts'

const AttentionStep = Schema.Literals(['Previous', 'Next', 'Waiting', 'Unread'])

export type AttentionStep = typeof AttentionStep.Type

const KeptResult = Schema.Struct({
  id: ThreadId,
  status: Schema.Literals(['Done', 'Failed']),
  alert: ThreadSummary.fields.alert,
})

export type KeptResult = typeof KeptResult.Type

const PendingAnswer = Schema.Struct({
  id: ThreadId,
  toolCallId: ToolCallId,
  inputId: InputId,
  next: Schema.NullOr(ThreadId),
  navigation: Schema.Natural,
})

export const inboxMessages = {
  OpenedInbox: {},
  ClosedInbox: {},
  PickedInboxThread: { id: ThreadId },
  SteppedAttention: { step: AttentionStep },
  EditedAnswer: { id: ThreadId, toolCallId: ToolCallId, draft: AnswerDraft },
  SubmittedAnswer: { id: ThreadId, toolCallId: ToolCallId, inputId: InputId },
  SettledAnswer: { id: ThreadId, toolCallId: ToolCallId, accepted: Schema.Boolean },
}

export const inboxFields = {
  arrival: Schema.NullOr(Arrival),
  inboxOpen: Schema.Boolean,
  keptResult: Schema.NullOr(KeptResult),
  pendingAnswer: Schema.NullOr(PendingAnswer),
  answerDrafts: Schema.Record(
    Schema.String,
    Schema.Struct({ toolCallId: ToolCallId, draft: AnswerDraft }),
  ),
}

export const initialInbox = {
  arrival: null,
  inboxOpen: false,
  keptResult: null,
  pendingAnswer: null,
  answerDrafts: {},
}

export const coversThread = ({
  settings,
  inboxOpen,
}: {
  readonly settings: unknown
  readonly inboxOpen: boolean
}) => settings !== null || inboxOpen

export const attentionShortcuts = [
  { step: 'Previous', key: 'ArrowUp', label: 'Previous in queue' },
  { step: 'Next', key: 'ArrowDown', label: 'Next in queue' },
  { step: 'Waiting', key: 'ArrowLeft', label: 'Next waiting' },
  { step: 'Unread', key: 'ArrowRight', label: 'Next unread' },
] as const
