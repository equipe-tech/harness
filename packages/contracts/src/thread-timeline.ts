import { Schema } from 'effect'

import { BackgroundCommand } from './background-command.ts'
import { InputId, NoticeId, RunId, ThreadId } from './ids.ts'
import { AttachmentName, DeliveredAttachment, InputAttachment } from './input-attachment.ts'
import { Mention } from './mention.ts'
import { QuestionReply } from './question.ts'
import {
  RecordedAt,
  RetriedFailure,
  RunFailure,
  ThreadEventData,
  ThreadOrigin,
  ThreadSequence,
} from './thread-event.ts'
import { RunUsage } from './thread-meters.ts'

export const ToolKind = Schema.Literals([
  'Command',
  'CommandSession',
  'Read',
  'Edit',
  'Search',
  'Files',
  'Recall',
  'BranchRename',
  'Script',
  'Question',
  'Task',
  'WorkerMessage',
  'Other',
])

const ToolStatus = Schema.Literals([
  'Running',
  'Waiting',
  'Completed',
  'Failed',
  'Cancelled',
  'Interrupted',
])

const WorkStep = Schema.TaggedUnion({
  Thought: { sequence: ThreadSequence, text: Schema.String },
  Tool: {
    sequence: ThreadSequence,
    kind: ToolKind,
    name: Schema.String,
    target: Schema.String,
    status: ToolStatus,
    changes: Schema.optionalKey(Schema.Struct({ added: Schema.Natural, removed: Schema.Natural })),
    startedAt: RecordedAt,
    finishedAt: RecordedAt,
  },
  Retry: {
    sequence: ThreadSequence,
    reason: RetriedFailure,
    attempt: Schema.Int.check(Schema.isGreaterThan(0)),
    retryAt: Schema.Natural,
  },
  Compaction: { sequence: ThreadSequence },
  Instructions: { sequence: ThreadSequence, paths: Schema.Array(Schema.NonEmptyString) },
  WorkerQuestion: { sequence: ThreadSequence, text: Schema.String },
})

export type WorkStep = typeof WorkStep.Type

export const TimelineEntry = Schema.TaggedUnion({
  ThreadRequest: {
    sequence: ThreadSequence,
    request: InputId,
    target: ThreadId,
    text: Schema.String,
    sentAt: RecordedAt,
    status: Schema.Union([
      Schema.Literal('queued'),
      ThreadEventData.cases.ThreadRequestProgress.fields.status,
      ThreadEventData.cases.ThreadRequestClosed.fields.status,
    ]),
    reason: ThreadEventData.cases.ThreadRequestClosed.fields.reason,
    waitingFor: ThreadEventData.cases.ThreadRequestProgress.fields.waitingFor,
  },
  ThreadNotice: {
    sequence: ThreadSequence,
    notice: NoticeId,
    source: ThreadId,
    text: Schema.String,
    sentAt: RecordedAt,
    queued: Schema.optionalKey(Schema.Literal(true)),
  },
  RoomPosts: {
    sequence: ThreadSequence,
    room: ThreadEventData.cases.RoomPostsRead.fields.room,
    posts: ThreadEventData.cases.RoomPostsRead.fields.posts,
    older: ThreadEventData.cases.RoomPostsRead.fields.older,
  },
  Message: {
    sequence: ThreadSequence,
    role: Schema.Literals(['User', 'Assistant', 'Agent']),
    origin: Schema.optionalKey(ThreadOrigin),
    inputId: Schema.optionalKey(InputId),
    text: Schema.String,
    final: Schema.optionalKey(Schema.Literal(true)),
    runUsage: Schema.optionalKey(RunUsage),
    attachments: Schema.optionalKey(Schema.Array(InputAttachment)),
    mentions: Schema.optionalKey(Schema.Array(Mention)),
    sentAt: RecordedAt,
    queued: Schema.optionalKey(Schema.Literal(true)),
    joined: Schema.optionalKey(Schema.Literal(true)),
  },
  Answer: {
    sequence: ThreadSequence,
    inputId: Schema.optionalKey(InputId),
    questions: Schema.Array(Schema.String),
    previews: Schema.optionalKey(Schema.Array(Schema.Array(Schema.String))),
    reply: Schema.Union([QuestionReply, Schema.TaggedStruct('Text', { text: Schema.String })]),
    at: Schema.optionalKey(Schema.Natural),
  },
  AttachmentsWithheld: { sequence: ThreadSequence, names: Schema.Array(AttachmentName) },
  Work: {
    sequence: ThreadSequence,
    steps: Schema.Array(WorkStep),
    images: Schema.optionalKey(Schema.Array(DeliveredAttachment)),
    open: Schema.Boolean,
    startedAt: RecordedAt,
    finishedAt: RecordedAt,
  },
  RunStopped: {
    sequence: ThreadSequence,
    cause: Schema.Literals(['Cancelled', 'Paused', 'Failed']),
    reason: Schema.optionalKey(RunFailure.fields.reason),
    at: Schema.optionalKey(Schema.Natural),
  },
  BackgroundFinished: {
    sequence: ThreadSequence,
    name: BackgroundCommand.fields.name,
    status: BackgroundCommand.fields.status,
    exitCode: BackgroundCommand.fields.exitCode,
    lost: Schema.optionalKey(Schema.Literal(true)),
  },
  RunContinued: {
    sequence: ThreadSequence,
    background: Schema.optionalKey(Schema.Literal(true)),
    at: Schema.optionalKey(Schema.Natural),
    model: Schema.optionalKey(Schema.NonEmptyString),
    joined: Schema.optionalKey(Schema.Literal(true)),
  },
})

export type TimelineEntry = typeof TimelineEntry.Type

export const TaskList = Schema.Struct({
  runId: RunId,
  steps: Schema.Array(
    Schema.Struct({
      text: Schema.String,
      status: Schema.Literals(['Pending', 'InProgress', 'Completed']),
      durationMs: Schema.optionalKey(Schema.Natural),
    }),
  ),
})
