import { GroupThreads as WorkspaceGroupThreads, ThreadGroup } from '@harness/contracts/coordination'
import { ThreadId } from '@harness/contracts/ids'
import { LifecycleRequest, ThreadLifecycle } from '@harness/contracts/thread-lifecycle'
import { ThreadSummary } from '@harness/contracts/workspace-sync'
import { Schema, Struct } from 'effect'

import { speeds, thinkingLevels } from './model-provider.ts'
import { executeCoordination, WaitThread, waitThreadName } from './thread-coordination.ts'
import type { ThreadCoordination } from './thread-coordination.ts'
import { compileTool, toolDefinition } from './tool-registry.ts'

const notify = Schema.optionalKey(
  Schema.Boolean.annotate({
    description: 'Receive one follow-up when the outcome is ready. Defaults to false.',
  }),
)

const threadTool = <A extends Schema.Json>(
  name: string,
  description: string,
  inputSchema: Schema.Codec<A, unknown>,
) => {
  const tool = compileTool({
    name,
    description,
    inputSchema,
    lockMode: 'none',
    outputSchema: Schema.String,
  })

  return {
    definition: tool.definition,
    bind: (service: ThreadCoordination['Service']) =>
      tool.bind((args, { workingDirectory: _directory, ...identity }) =>
        executeCoordination(service, identity, name, args),
      ),
  }
}

export const StartThread = Schema.Struct({
  title: ThreadGroup.fields.name,
  task: Schema.NonEmptyString,
  checkout: Schema.Literals(['current', 'new']),
  base: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description:
        'Required for a new worktree. A local branch such as main, used as it is, or a remote branch such as origin/main, fetched first.',
    }),
  ),
  branch: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description: 'Name of the new branch. Omit it for an automatic name.',
    }),
  ),
  group: Schema.optionalKey(
    ThreadGroup.fields.id.annotate({
      description:
        'Create the thread in this existing group from tools.threads. Omit to share the group of this thread.',
    }),
  ),
  model: Schema.optionalKey(Schema.NonEmptyString),
  thinking: Schema.optionalKey(Schema.Literals(thinkingLevels)),
  speed: Schema.optionalKey(Schema.Literals(speeds)),
  notify,
})

export const MessageThread = Schema.Struct({
  thread: ThreadId,
  text: Schema.NonEmptyString,
  notify,
})

const direct = [
  threadTool(
    'start_thread',
    'Start an independent conversation in this project. Share the current checkout or create a new worktree from base. Returns a receipt without waiting. Queued does not mean started: the outcome reports a start that fails later.',
    StartThread,
  ),
  threadTool(
    'message_thread',
    'Send a request to another thread of this project from tools.threads. Queues behind active work and returns a receipt without waiting.',
    MessageThread,
  ),
  threadTool(
    'cancel_thread_request',
    'Withdraw your queued request, or request cancellation of its run or of the background waits that hold it open. A requested cancellation is not a confirmed stop.',
    WaitThread,
  ),
]

const wait = toolDefinition({
  name: waitThreadName,
  description:
    'Wait for the outcome of one of your requests. Use the request ID from the receipt, not the thread ID.',
  inputSchema: WaitThread,
})

export const ListThreads = Schema.Struct({
  query: Schema.optionalKey(Schema.String),
  lifecycle: Schema.optionalKey(ThreadLifecycle.fields.state),
  group: Schema.optionalKey(Schema.NullOr(ThreadGroup.fields.id)),
  status: Schema.optionalKey(ThreadSummary.fields.status),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
})

export const ThreadStatus = Schema.Struct({ threads: Schema.Array(ThreadId) })

export const OrganizeThread = Schema.Union([
  Schema.Struct({
    thread: ThreadId,
    action: Schema.Literals(['rename', 'pin', 'unpin', 'archive']),
    title: Schema.optionalKey(ThreadGroup.fields.name),
  }),
  Schema.Struct({
    thread: ThreadId,
    action: Schema.Literals(['complete', 'reopen']),
    sequence: LifecycleRequest.fields.sequence,
    revision: LifecycleRequest.fields.revision,
  }),
])

export const GroupThreads = Schema.Struct(Struct.omit(WorkspaceGroupThreads.fields, ['project']))

const nested = [
  threadTool(
    'threads',
    'List the other threads of this project without conversation text. Filter by status, group ID (null for ungrouped) or lifecycle. Returns JSON.',
    ListThreads,
  ),
  threadTool(
    'thread_status',
    'Check thread state and request progress without conversation text. A running request with waitingFor ended its run and continues after those background waits. Includes lifecycle, sequence, revision and canComplete/canReopen hints. Returns JSON.',
    ThreadStatus,
  ),
  threadTool(
    'organize_thread',
    'Rename, pin, unpin, archive, complete or reopen another thread, only when the user asks for it. Provide title for rename. For complete or reopen, pass the exact sequence and revision (including null) from tools.threads or tools.thread_status. Eligibility is rechecked on write.',
    OrganizeThread,
  ),
  threadTool(
    'group_threads',
    'Manage groups of independent threads, only when the user asks for it.',
    GroupThreads,
  ),
]

export const coordinationNames = new Set([
  ...direct.map(({ definition }) => definition.name),
  ...nested.map(({ definition }) => definition.name),
  wait.name,
])

export const coordinationTools = (service: ThreadCoordination['Service']) => ({
  direct: direct.map((tool) => tool.bind(service)),
  nested: nested.map((tool) => tool.bind(service)),
  wait,
})
