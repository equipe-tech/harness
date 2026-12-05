import { Schema } from 'effect'
import { Rpc, RpcGroup, RpcMiddleware } from 'effect/rpc'

import { InputId, ThreadId } from './ids.ts'
import { ThreadSequence } from './thread-event.ts'

const ThreadStatus = Schema.Literals(['Waiting', 'Running', 'Open', 'Done'])

export const ThreadSummary = Schema.Struct({
  id: ThreadId,
  project: Schema.NonEmptyString,
  projectName: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  provider: Schema.Literals(['Claude', 'Codex']),
  status: ThreadStatus,
  age: Schema.optionalKey(Schema.String),
})

export type ThreadSummary = typeof ThreadSummary.Type

const TimelineEntry = Schema.TaggedUnion({
  Message: {
    sequence: ThreadSequence,
    role: Schema.Literals(['User', 'Assistant']),
    text: Schema.String,
  },
  Tool: {
    sequence: ThreadSequence,
    name: Schema.String,
    detail: Schema.String,
    result: Schema.String,
    succeeded: Schema.Boolean,
  },
})

export const ThreadDetail = Schema.Struct({
  ...ThreadSummary.fields,
  timeline: Schema.Array(TimelineEntry),
  model: Schema.String,
  thinking: Schema.String,
  host: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  draft: Schema.optionalKey(Schema.String),
  execution: Schema.optionalKey(Schema.Literals(['Running', 'Failed'])),
  meters: Schema.optionalKey(
    Schema.Struct({ context: Schema.Natural, cache: Schema.Natural, quota: Schema.Natural }),
  ),
})

export type ThreadDetail = typeof ThreadDetail.Type

export const Workspace = Schema.Struct({
  threads: Schema.Array(ThreadSummary),
  preview: Schema.Boolean,
})

export type Workspace = typeof Workspace.Type

export class WorkspaceError extends Schema.TaggedError<WorkspaceError>()('WorkspaceError', {
  reason: Schema.Literals([
    'Unavailable',
    'NotFound',
    'Unauthorized',
    'Busy',
    'InvalidSettings',
    'InvalidInput',
    'ReadOnly',
  ]),
}) {}

export const threadInputLength = 10_000

export const SubmitThreadInput = Schema.Struct({
  id: ThreadId,
  inputId: InputId.check(Schema.isMaxLength(100)),
  text: Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.isMaxLength(threadInputLength)),
})

export type SubmitThreadInput = typeof SubmitThreadInput.Type

export const workspaceRpcPath = '/rpc/'
export const workspaceSocketPath = '/live'

export class WorkspaceAccess extends RpcMiddleware.Service<WorkspaceAccess>()('WorkspaceAccess', {
  error: WorkspaceError,
}) {}

export const WorkspaceRpc = RpcGroup.make(
  Rpc.make('GetWorkspace', { success: Workspace, error: WorkspaceError }),
  Rpc.make('GetThread', {
    payload: { id: ThreadId },
    success: ThreadDetail,
    error: WorkspaceError,
  }),
  Rpc.make('WatchThread', {
    payload: { id: ThreadId },
    success: ThreadDetail,
    error: WorkspaceError,
    stream: true,
  }),
  Rpc.make('SubmitThreadInput', {
    payload: SubmitThreadInput,
    success: InputId,
    error: WorkspaceError,
  }),
).middleware(WorkspaceAccess)
