import { GroupThreads as WorkspaceGroupThreads, ThreadGroup } from '@harness/contracts/coordination'
import { ThreadId } from '@harness/contracts/ids'
import { LifecycleRequest, ThreadLifecycle } from '@harness/contracts/thread-lifecycle'
import { ThreadSummary } from '@harness/contracts/workspace-sync'
import { Schema, Struct } from 'effect'

import { speeds, thinkingLevels } from './model-provider.ts'
import type { CoordinationScope } from './run-authority.ts'
import { executeCoordination, WaitThread } from './thread-coordination.ts'
import type { ThreadCoordination } from './thread-coordination.ts'
import { compileTool } from './tool-registry.ts'

const notify = Schema.optionalKey(
  Schema.Boolean.annotate({
    description:
      'Harness wakes you with the outcome after your turn ends. Defaults to true. Set false when you need no answer.',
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
  title: Schema.optionalKey(
    ThreadGroup.fields.name.annotate({
      description:
        'Only a title that the user asked for. Omit it to let Harness suggest one from the task when automatic titles are on. Refer to the thread by its returned ID.',
    }),
  ),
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

export const sendNoticeName = 'send_notice'

export const noticeLimits = { calls: 8, threads: 32, characters: 2000 }

export const SendNotice = Schema.Struct({
  threads: Schema.Array(ThreadId).annotate({
    description: `1 to ${noticeLimits.threads} thread IDs from tools.threads.`,
  }),
  text: Schema.NonEmptyString.annotate({
    description: `What the threads must know, up to ${noticeLimits.characters} characters. They read it as one quoted text.`,
  }),
})

const sendNotice = threadTool(
  sendNoticeName,
  'Tell one or more threads of this project something that they must know now, such as to hold, reorder or resume heavy work while another task has priority. One-way: nobody answers and no outcome arrives, so ask for work or an answer with a request instead. A working thread reads it at its next step, in the same run. Any other thread is not woken and reads it when its next run starts or continues. Queued does not mean read. A hold stays until you lift it, so tell the same threads when they can resume. A notice never authorizes an action that needs approval.',
  SendNotice,
)

const direct = [
  threadTool(
    'start_thread',
    'Start an independent conversation in this project. Share the current checkout or create a new worktree from base. Returns a receipt without waiting. Queued does not mean started: the outcome reports a start that fails later. Do not poll for it.',
    StartThread,
  ),
  threadTool(
    'message_thread',
    'Send a request to another thread of this project from tools.threads. A busy thread sees it only after its current turn. Returns a receipt without waiting.',
    MessageThread,
  ),
  threadTool(
    'cancel_thread_request',
    'Withdraw your queued request, or request cancellation of its run or of the background waits that hold it open. A requested cancellation is not a confirmed stop.',
    WaitThread,
  ),
  sendNotice,
]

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
    'Check thread state and request progress without conversation text. Waiting means that the user must answer a question there, which does not wake you. A thread or request with waitingFor ended its run and continues after that work. Do not poll for an outcome: end your turn. Includes lifecycle, sequence, revision and canComplete/canReopen hints. Returns JSON.',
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
])

const noticeTools = new Set([sendNoticeName, 'threads', 'thread_status'])

export const scopeAllows = (scope: CoordinationScope | undefined, name: string) =>
  scope === 'Full' || (scope === 'Notices' && noticeTools.has(name))

export const coordinationTools = (
  service: ThreadCoordination['Service'],
  scope: CoordinationScope,
) => {
  const bind = (tools: typeof direct) =>
    tools
      .filter(({ definition }) => scopeAllows(scope, definition.name))
      .map((tool) => tool.bind(service))

  return { direct: bind(direct), nested: bind(nested) }
}
