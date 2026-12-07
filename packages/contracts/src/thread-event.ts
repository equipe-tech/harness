import { Schema, Tuple } from 'effect'

import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from './ids.ts'
import { InputAttachments } from './input-attachment.ts'
import { ThreadSettings } from './thread-settings.ts'
import { ToolOutcome, TurnItem } from './turn-item.ts'

export const Delivery = Schema.Literals(['Interrupt', 'FollowUp'])

export type Delivery = typeof Delivery.Type

export const ScriptLine = Schema.Int.check(Schema.isGreaterThan(0))

export const NestedToolCall = Schema.Struct({
  cellId: CellId,
  line: ScriptLine,
  name: Schema.NonEmptyString,
  arguments: Schema.Json,
})

export type NestedToolCall = typeof NestedToolCall.Type

export const ModelUsage = Schema.Struct({
  input: Schema.Natural,
  output: Schema.Natural,
  cacheRead: Schema.Natural,
  cacheWrite: Schema.Natural,
})

export type ModelUsage = typeof ModelUsage.Type

export const ThreadSequence = Schema.Int.check(Schema.isGreaterThan(0))

export const RecordedAt = Schema.NullOr(Schema.Natural)

const questionText = Schema.NonEmptyString.check(Schema.isTrimmed())

export const Question = Schema.Struct({
  question: questionText,
  options: Schema.Array(questionText),
})

export const SummaryExcerpt = Schema.Struct({
  category: Schema.Literals(['Request', 'File', 'Failure', 'Result', 'AssistantText', 'RunNote']),
  source: ThreadSequence,
  text: Schema.String,
})

export type SummaryExcerpt = typeof SummaryExcerpt.Type

export const RetriedFailure = Schema.Literals([
  'TransportFailed',
  'ProviderFailed',
  'RateLimited',
  'StreamFailed',
  'MissingResponseEnd',
  'InactivityTimeout',
])

export type RetriedFailure = typeof RetriedFailure.Type

export const ProviderFailureReason = Schema.Literals([
  ...RetriedFailure.literals,
  'DuplicateToolCall',
  'ProviderUnavailable',
  'SignedOut',
  'BillingRestricted',
  'AccountChanged',
  'UsageLimitReached',
  'InvalidRequest',
  'ContextOverflow',
  'InvalidResponse',
  'AttachmentMissing',
  'ImageRejected',
  'ThreadBusy',
])

export type ProviderFailureReason = typeof ProviderFailureReason.Type

export const RunFailure = Schema.Struct({
  reason: Schema.Union([ProviderFailureReason, Schema.Literal('ThreadStoreFailed')]),
  message: Schema.String,
})

export type RunFailure = typeof RunFailure.Type

const CommandSessionId = Schema.Int.check(Schema.isGreaterThan(0))

const CellWorkerShutdown = Schema.Literals(['Closed', 'Abandoned'])

export type CellWorkerShutdown = typeof CellWorkerShutdown.Type

export const ThreadEventData = Schema.Union([
  Schema.TaggedStruct('InputQueued', {
    inputId: InputId,
    text: Schema.String,
    delivery: Delivery,
    attachments: InputAttachments,
    account: Schema.optionalKey(Schema.NonEmptyString),
  }),
  Schema.TaggedStruct('InputAccepted', { inputId: InputId, runId: RunId }),
  Schema.TaggedStruct('InputWithdrawn', { inputId: InputId }),
  Schema.TaggedStruct('ItemCompleted', { runId: RunId, responseId: ResponseId, item: TurnItem }),
  Schema.TaggedStruct('ResponseEnded', {
    runId: RunId,
    responseId: ResponseId,
    model: Schema.NonEmptyString,
    usage: ModelUsage,
    promptCharacters: Schema.Natural,
  }),
  Schema.TaggedStruct('ResponseRetryScheduled', {
    runId: RunId,
    responseId: ResponseId,
    reason: RetriedFailure,
    attempt: Schema.Int.check(Schema.isGreaterThan(0)),
    retryAt: Schema.Natural,
  }),
  Schema.TaggedStruct('CellStarted', { runId: RunId, cellId: CellId, toolCallId: ToolCallId }),
  Schema.TaggedStruct('CellEnded', {
    runId: RunId,
    cellId: CellId,
    status: Schema.Literals(['Completed', 'Failed', 'Interrupted', 'InterruptedByRestart']),
    workerShutdown: Schema.optionalKey(CellWorkerShutdown),
  }),
  Schema.TaggedStruct('ToolCallStarted', {
    runId: RunId,
    toolCallId: ToolCallId,
    nested: Schema.optionalKey(NestedToolCall),
  }),
  Schema.TaggedStruct('ToolCallFinished', {
    runId: RunId,
    toolCallId: ToolCallId,
    outcome: ToolOutcome,
    nested: Schema.optionalKey(Schema.Struct({ cellId: CellId, line: ScriptLine })),
  }),
  Schema.TaggedStruct('CommandSessionOpened', { runId: RunId, sessionId: CommandSessionId }),
  Schema.TaggedStruct('CommandSessionClosed', {
    runId: RunId,
    sessionId: CommandSessionId,
    reason: Schema.Literals(['Exited', 'Lost']),
  }),
  Schema.TaggedStruct('QuestionAsked', {
    runId: RunId,
    toolCallId: ToolCallId,
    ...Question.fields,
  }),
  Schema.TaggedStruct('QuestionAnswered', {
    runId: RunId,
    toolCallId: ToolCallId,
    inputId: InputId,
    text: Schema.String,
  }),
  Schema.TaggedStruct('TaskDelegated', {
    runId: RunId,
    toolCallId: ToolCallId,
    worker: ThreadId,
    task: Schema.NonEmptyString,
    settings: Schema.optionalKey(ThreadSettings),
    account: Schema.optionalKey(Schema.NonEmptyString),
  }),
  Schema.TaggedStruct('WorkerMessaged', {
    runId: RunId,
    toolCallId: ToolCallId,
    worker: ThreadId,
    text: Schema.NonEmptyString,
    account: Schema.optionalKey(Schema.NonEmptyString),
  }),
  Schema.TaggedStruct('TaskAsked', {
    runId: RunId,
    toolCallId: ToolCallId,
    ...Question.fields,
  }),
  Schema.TaggedStruct('TaskFinished', { runId: RunId, toolCallId: ToolCallId }),
  Schema.TaggedStruct('ProviderAccountBound', { runId: RunId, account: Schema.NonEmptyString }),
  Schema.TaggedStruct('ProviderAccountChanged', { runId: RunId }),
  Schema.TaggedStruct('HistoryCompacted', {
    runId: RunId,
    reason: Schema.Literals(['Trigger', 'Overflow']),
    firstKept: ThreadSequence,
    summary: Schema.String,
    excerpts: Schema.Array(SummaryExcerpt),
    dropped: Schema.Natural,
  }),
  Schema.TaggedStruct('AttachmentsWithheld', { runId: RunId, through: ThreadSequence }),
  Schema.TaggedStruct('RunPaused', { runId: RunId, ...RunFailure.fields }),
  Schema.TaggedStruct('RunCancelled', { runId: RunId }),
  Schema.TaggedStruct('RunEnded', { runId: RunId, failure: Schema.optionalKey(RunFailure) }),
]).pipe(Schema.toTaggedUnion('_tag'))

export type ThreadEventData = typeof ThreadEventData.Type

export const ThreadEvent = ThreadEventData.mapMembers(
  Tuple.map(Schema.fieldsAssign({ sequence: ThreadSequence, recordedAt: RecordedAt })),
).pipe(Schema.toTaggedUnion('_tag'))

export type ThreadEvent = typeof ThreadEvent.Type
