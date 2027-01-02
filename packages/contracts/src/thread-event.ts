import { Schema, SchemaGetter, Tuple } from 'effect'

import { BackgroundCommand } from './background-command.ts'
import { BoardProposal, BoardReport, ParkedBoardWait, ObjectiveId } from './board.ts'
import { cellImageByteLimit, CheckpointDigest, ScriptCall } from './cell-script.ts'
import { CellId, InputId, NoticeId, ResponseId, RunId, ThreadId, ToolCallId } from './ids.ts'
import { attachmentCountLimit, InputAttachment, InputAttachments } from './input-attachment.ts'
import { Mentions } from './mention.ts'
import { legacyQuestion, QuestionReply, Questions } from './question.ts'
import { RoomId, roomLimits } from './room.ts'
import { TeamLimitPause } from './team-limit.ts'
import { CreateThread } from './thread-input.ts'
import { ThreadSettings } from './thread-settings.ts'
import { WatchReport } from './thread-watch.ts'
import { ToolOutcome, TurnItem } from './turn-item.ts'
import { WorkerRole } from './worker-role.ts'
import { WorkspaceError } from './workspace-error.ts'

export const Delivery = Schema.Literals(['Interrupt', 'FollowUp'])

export type Delivery = typeof Delivery.Type

export const ThreadOrigin = Schema.Struct({
  thread: ThreadId,
  request: InputId,
  kind: Schema.Literals(['Request', 'Outcome']),
  invitation: Schema.optionalKey(ObjectiveId),
})

export type ThreadOrigin = typeof ThreadOrigin.Type

export const NestedToolCall = Schema.Struct({ cellId: CellId, ...ScriptCall.fields })

export type NestedToolCall = typeof NestedToolCall.Type

const CellImages = Schema.Array(InputAttachment).check(
  Schema.isMaxLength(attachmentCountLimit),
  Schema.makeFilter(
    (images) => images.reduce((sum, image) => sum + image.size, 0) <= cellImageByteLimit,
  ),
)

const CellDelivery = Schema.Struct({
  cellId: CellId,
  status: Schema.Literals(['Yielded', 'Collected']),
  images: Schema.optionalKey(CellImages),
})

export type CellDelivery = typeof CellDelivery.Type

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

const ResponseDecision = Schema.Literals(['Continue', 'End', 'OutputLimitReached'])

export type ResponseDecision = typeof ResponseDecision.Type

export const ThreadSequence = Schema.Int.check(Schema.isGreaterThan(0))

export const RecordedAt = Schema.NullOr(Schema.Natural)

export const SummaryExcerpt = Schema.Struct({
  category: Schema.Literals(['Request', 'File', 'Failure', 'Result', 'AssistantText', 'RunNote']),
  origin: Schema.optionalKey(ThreadOrigin),
  notice: Schema.optionalKey(Schema.Literal(true)),
  room: Schema.optionalKey(Schema.Literal(true)),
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
  'AccountCheckFailed',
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
  'OutputLimitReached',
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

const noticeFields = { notice: NoticeId, source: ThreadId, text: Schema.NonEmptyString }

export const ThreadEventData = Schema.Union([
  Schema.TaggedStruct('BoardReportDelivered', BoardReport.fields),
  Schema.TaggedStruct('InputQueued', {
    inputId: InputId,
    origin: Schema.optionalKey(ThreadOrigin),
    text: Schema.String,
    delivery: Delivery,
    attachments: InputAttachments,
    mentions: Mentions,
    account: Schema.optionalKey(Schema.NonEmptyString),
    continuation: Schema.optionalKey(Schema.Literal(true)),
    mayCoordinate: Schema.optionalKey(Schema.Literal(true)),
    mayNotify: Schema.optionalKey(Schema.Literal(true)),
    mayUseBoard: Schema.optionalKey(Schema.Literal(true)),
    model: Schema.optionalKey(Schema.NonEmptyString),
    background: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          id: CommandSessionId,
          status: Schema.Literals(['completed', 'error']),
          exitCode: BackgroundCommand.fields.exitCode,
          name: Schema.optionalKey(BackgroundCommand.fields.name),
          lost: Schema.optionalKey(Schema.Literal(true)),
          watch: Schema.optionalKey(WatchReport),
        }),
      ),
    ),
  }),
  Schema.TaggedStruct('InputAccepted', { inputId: InputId, runId: RunId }),
  Schema.TaggedStruct('InputWithdrawn', { inputId: InputId }),
  Schema.TaggedStruct('ThreadRequested', {
    runId: RunId,
    toolCallId: ToolCallId,
    request: InputId,
    target: ThreadId,
    text: Schema.String,
    notify: Schema.Boolean,
    invitation: Schema.optionalKey(ObjectiveId),
    create: Schema.optionalKey(CreateThread),
    title: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct('ThreadRequestProgress', {
    request: InputId,
    status: Schema.Literals(['running', 'waiting']),
    targetRun: RunId,
    waitingFor: Schema.optionalKey(Schema.NonEmptyArray(BackgroundCommand.fields.name)),
  }),
  Schema.TaggedStruct('ThreadNotificationSkipped', { request: InputId }),
  Schema.TaggedStruct('ThreadRequestClosed', {
    request: InputId,
    status: Schema.Literals([
      'completed',
      'failed',
      'cancelled',
      'paused',
      'taken_over',
      'unavailable',
    ]),
    answer: Schema.optionalKey(Schema.String),
    targetRun: Schema.optionalKey(RunId),
    reason: Schema.optionalKey(WorkspaceError.fields.reason),
  }),
  Schema.TaggedStruct('ThreadNoticeQueued', noticeFields),
  Schema.TaggedStruct('ThreadNoticeRead', { runId: RunId, ...noticeFields, sentAt: RecordedAt }),
  Schema.TaggedStruct('RoomPostsRead', {
    runId: RunId,
    room: RoomId,
    through: Schema.Natural,
    older: Schema.Natural,
    posts: Schema.NonEmptyArray(
      Schema.Struct({
        sequence: Schema.Natural,
        author: Schema.NullOr(ThreadId),
        text: Schema.NonEmptyString,
        postedAt: Schema.Natural,
        mentioned: Schema.optionalKey(Schema.Literal(true)),
      }),
    ).check(Schema.isMaxLength(roomLimits.postsPerRead)),
  }),
  Schema.TaggedStruct('ParentObserved', {
    runId: RunId,
    status: Schema.Literals(['Running', 'Waiting', 'Failed', 'Done', 'Idle']),
    through: Schema.Natural,
  }),
  Schema.TaggedStruct('InheritedHistoryCompacted', {
    runId: RunId,
    firstKept: ThreadSequence,
    summary: Schema.String,
    excerpts: Schema.Array(SummaryExcerpt),
    dropped: Schema.Natural,
  }),
  Schema.TaggedStruct('ItemCompleted', { runId: RunId, responseId: ResponseId, item: TurnItem }),
  Schema.TaggedStruct('ResponseEnded', {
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
  Schema.TaggedStruct('CellStarted', {
    runId: RunId,
    cellId: CellId,
    toolCallId: ToolCallId,
    replayOf: Schema.optionalKey(CellId),
  }),
  Schema.TaggedStruct('CellEnded', {
    runId: RunId,
    cellId: CellId,
    status: Schema.Literals(['Completed', 'Failed', 'Interrupted', 'InterruptedByRestart']),
    workerShutdown: Schema.optionalKey(CellWorkerShutdown),
    checkpoint: Schema.optionalKey(CheckpointDigest),
    replayOf: Schema.optionalKey(CellId),
  }),
  Schema.TaggedStruct('CellOutputLost', {
    runId: RunId,
    cellId: CellId,
    status: Schema.Literals(['Completed', 'Failed', 'Interrupted']),
    replayOf: Schema.optionalKey(CellId),
  }),
  Schema.TaggedStruct('ToolCallStarted', {
    runId: RunId,
    toolCallId: ToolCallId,
    nested: Schema.optionalKey(NestedToolCall),
    boardWait: Schema.optionalKey(ParkedBoardWait),
  }),
  Schema.TaggedStruct('ToolCallFinished', {
    runId: RunId,
    toolCallId: ToolCallId,
    outcome: ToolOutcome,
    cellDelivery: Schema.optionalKey(CellDelivery),
    nested: Schema.optionalKey(Schema.Struct({ cellId: CellId, line: ScriptCall.fields.line })),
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
    lost: Schema.optionalKey(
      Schema.Struct({
        name: BackgroundCommand.fields.name,
        completion: BackgroundCommand.fields.completion,
      }),
    ),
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
    team: Schema.optionalKey(BoardProposal),
  }),
  Schema.TaggedStruct('QuestionAnswered', {
    runId: RunId,
    toolCallId: ToolCallId,
    inputId: InputId,
    text: Schema.String,
    reply: Schema.optionalKey(QuestionReply),
    teamQuestionSequence: Schema.optionalKey(ThreadSequence),
  }),
  Schema.TaggedStruct('TaskDelegated', {
    runId: RunId,
    toolCallId: ToolCallId,
    worker: ThreadId,
    task: Schema.NonEmptyString,
    settings: Schema.optionalKey(ThreadSettings),
    role: Schema.optionalKey(WorkerRole),
    isolation: Schema.optionalKey(
      Schema.Struct({ base: Schema.optionalKey(Schema.NonEmptyString) }),
    ),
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
    omitRecallGuidance: Schema.optionalKey(Schema.Literal(true)),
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
  Schema.TaggedStruct('RunPaused', {
    runId: RunId,
    ...RunFailure.fields,
    teamLimit: Schema.optionalKey(TeamLimitPause),
    failedBoardNote: Schema.optionalKey(InputId),
    pendingEnd: Schema.optionalKey(Schema.Literal('CommandSessionClosure')),
  }),
  Schema.TaggedStruct('RunCancelled', {
    runId: RunId,
    source: Schema.optionalKey(ThreadId),
    cause: Schema.optionalKey(Schema.Literal('BoardWait')),
    afterEnd: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.TaggedStruct('RunEnded', {
    runId: RunId,
    failure: Schema.optionalKey(RunFailure),
    waits: Schema.optionalKey(
      Schema.NonEmptyArray(Schema.Struct({ id: CommandSessionId, runId: RunId })),
    ),
  }),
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
    Schema.decodeTo(QuestionEvent, {
      decode: SchemaGetter.transform(({ _tag, runId, toolCallId, question, options }) => ({
        _tag,
        runId,
        toolCallId,
        questions: [legacyQuestion(question, options)],
      })),
      encode: SchemaGetter.forbiddenEncoding,
    }),
  ),
])

export const ThreadEvent = ThreadEventData.mapMembers(
  Tuple.map(Schema.fieldsAssign({ sequence: ThreadSequence, recordedAt: RecordedAt })),
).pipe(Schema.toTaggedUnion('_tag'))

export type ThreadEvent = typeof ThreadEvent.Type
