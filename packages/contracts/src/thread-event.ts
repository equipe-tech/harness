import { Schema, SchemaTransformation, Tuple } from 'effect'

import { BackgroundCommand } from './background-command.ts'
import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from './ids.ts'
import { InputAttachments } from './input-attachment.ts'
import { Mentions } from './mention.ts'
import { ProviderName } from './provider-account.ts'
import { legacyQuestion, QuestionReply, Questions } from './question.ts'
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
  cacheWriteOneHour: Schema.optionalKey(Schema.Natural),
})

export type ModelUsage = typeof ModelUsage.Type

const ResponseTiming = Schema.Struct({
  timeToFirstTokenMs: Schema.Natural,
  generationMs: Schema.Natural,
})

export type ResponseTiming = typeof ResponseTiming.Type

export const ResponseReasonCode = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/))

const ResponseOutcome = Schema.TaggedUnion({
  Completed: {},
  ToolUse: {},
  Unfinished: {},
  OutputLimit: {},
  StopSequence: {},
  DeadlineExpired: {},
  Interrupted: {},
  Refusal: {},
  Unknown: { reason: Schema.optionalKey(ResponseReasonCode) },
})

export type ResponseOutcome = typeof ResponseOutcome.Type

const ResponseFailure = Schema.Literals([
  'OutputLimitReached',
  'DeadlineExpired',
  'ProviderInterrupted',
  'Refusal',
  'UnknownOutcome',
])

const ResponseDecision = Schema.Literals(['Continue', 'End', ...ResponseFailure.literals])

export type ResponseDecision = typeof ResponseDecision.Type

export const ThreadSequence = Schema.Int.check(Schema.isGreaterThan(0))

export const RecordedAt = Schema.NullOr(Schema.Natural)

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
  ...ResponseFailure.literals,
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

export const InstructionFile = Schema.Struct({
  path: Schema.NonEmptyString,
  text: Schema.String,
  changed: Schema.Boolean,
})

export type InstructionFile = typeof InstructionFile.Type

const CommandSessionId = Schema.Int.check(Schema.isGreaterThan(0))

const CellWorkerShutdown = Schema.Literals(['Closed', 'Abandoned'])

export type CellWorkerShutdown = typeof CellWorkerShutdown.Type

export const ThreadEventData = Schema.Union([
  Schema.TaggedStruct('InputQueued', {
    inputId: InputId,
    steerRunId: Schema.optionalKey(RunId),
    text: Schema.String,
    delivery: Delivery,
    attachments: InputAttachments,
    mentions: Mentions,
    account: Schema.optionalKey(Schema.NonEmptyString),
    continuation: Schema.optionalKey(Schema.Literal(true)),
    model: Schema.optionalKey(Schema.NonEmptyString),
    background: Schema.optionalKey(
      Schema.Union([
        Schema.Literal(true),
        Schema.Array(
          Schema.Struct({
            id: CommandSessionId,
            status: Schema.Literals(['completed', 'error']),
            exitCode: BackgroundCommand.fields.exitCode,
          }),
        ),
      ]),
    ),
  }),
  Schema.TaggedStruct('InputAccepted', { inputId: InputId, runId: RunId }),
  Schema.TaggedStruct('InputWithdrawn', { inputId: InputId }),
  Schema.TaggedStruct('ItemCompleted', { runId: RunId, responseId: ResponseId, item: TurnItem }),
  Schema.TaggedStruct('ResponseStarted', {
    runId: RunId,
    responseId: ResponseId,
    provider: Schema.optionalKey(ProviderName),
    ...ThreadSettings.fields,
    attempt: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  Schema.TaggedStruct('ResponseFailed', {
    runId: RunId,
    responseId: ResponseId,
    reason: ProviderFailureReason,
  }),
  Schema.TaggedStruct('ResponseInterrupted', {
    runId: RunId,
    responseId: ResponseId,
    reason: Schema.Literals(['Steering', 'Cancellation', 'Restart']),
  }),
  Schema.TaggedStruct('ResponseEnded', {
    outcome: Schema.optionalKey(ResponseOutcome),
    runId: RunId,
    responseId: ResponseId,
    decision: Schema.optionalKey(ResponseDecision),
    model: Schema.NonEmptyString,
    usage: ModelUsage,
    timing: Schema.optionalKey(ResponseTiming),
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
  Schema.TaggedStruct('CommandSessionOpened', {
    runId: RunId,
    sessionId: CommandSessionId,
    background: Schema.optionalKey(BackgroundCommand),
  }),
  Schema.TaggedStruct('CommandSessionClosed', {
    runId: RunId,
    sessionId: CommandSessionId,
    reason: Schema.Literals(['Exited', 'Lost']),
    background: Schema.optionalKey(
      Schema.Struct({
        name: BackgroundCommand.fields.name,
        completion: BackgroundCommand.fields.completion,
        status: Schema.Literals(['completed', 'error', 'stopped']),
        finishedAt: Schema.Natural,
        exitCode: BackgroundCommand.fields.exitCode,
        diagnostic: BackgroundCommand.fields.diagnostic,
      }),
    ),
  }),
  Schema.TaggedStruct('QuestionAsked', {
    runId: RunId,
    toolCallId: ToolCallId,
    questions: Questions,
  }),
  Schema.TaggedStruct('QuestionAnswered', {
    runId: RunId,
    toolCallId: ToolCallId,
    inputId: InputId,
    text: Schema.String,
    reply: Schema.optionalKey(QuestionReply),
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
  Schema.TaggedStruct('TaskAsked', { runId: RunId, toolCallId: ToolCallId, questions: Questions }),
  Schema.TaggedStruct('TaskFinished', { runId: RunId, toolCallId: ToolCallId }),
  Schema.TaggedStruct('ProviderAccountBound', {
    runId: RunId,
    account: Schema.NonEmptyString,
    fallbackFrom: Schema.optionalKey(Schema.NonEmptyString),
  }),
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
  Schema.TaggedStruct('InstructionsLoaded', {
    runId: RunId,
    files: Schema.NonEmptyArray(InstructionFile),
  }),
  Schema.TaggedStruct('RunPaused', { runId: RunId, ...RunFailure.fields }),
  Schema.TaggedStruct('RunCancelled', { runId: RunId }),
  Schema.TaggedStruct('RunEnded', { runId: RunId, failure: Schema.optionalKey(RunFailure) }),
]).pipe(Schema.toTaggedUnion('_tag'))

export type ThreadEventData = typeof ThreadEventData.Type

const legacyQuestionFields = {
  runId: RunId,
  toolCallId: ToolCallId,
  question: Schema.NonEmptyString.check(Schema.isTrimmed()),
  options: Schema.Array(Schema.NonEmptyString.check(Schema.isTrimmed())),
}

const LegacyQuestionEvent = Schema.Union([
  Schema.TaggedStruct('QuestionAsked', legacyQuestionFields),
  Schema.TaggedStruct('TaskAsked', legacyQuestionFields),
])

const QuestionEvent = Schema.Union([
  Schema.toType(ThreadEventData.cases.QuestionAsked),
  Schema.toType(ThreadEventData.cases.TaskAsked),
])

export const StoredThreadEventData = Schema.Union([
  ThreadEventData,
  LegacyQuestionEvent.pipe(
    Schema.decodeTo(
      QuestionEvent,
      SchemaTransformation.transform<typeof QuestionEvent.Type, typeof LegacyQuestionEvent.Type>({
        decode: ({ _tag, runId, toolCallId, question, options }) => ({
          _tag,
          runId,
          toolCallId,
          questions: [legacyQuestion(question, options)],
        }),
        encode: (event) => {
          const [first] = event.questions

          return {
            _tag: event._tag,
            runId: event.runId,
            toolCallId: event.toolCallId,
            question: first?.question ?? '',
            options: first?.options.map(({ label }) => label) ?? [],
          }
        },
      }),
    ),
  ),
])

export const ThreadEvent = ThreadEventData.mapMembers(
  Tuple.map(Schema.fieldsAssign({ sequence: ThreadSequence, recordedAt: RecordedAt })),
).pipe(Schema.toTaggedUnion('_tag'))

export type ThreadEvent = typeof ThreadEvent.Type
