import { MessageThread, StartThread } from '@harness/agent-loop/coordination-tools'
import type { ThreadRequest } from '@harness/agent-loop/thread-requests'
import { requestedEvent } from '@harness/agent-loop/thread-store'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import type { BoardStart } from '@harness/contracts/board'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Checkout, CreateThread, SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import type { makeCoordination } from '@harness/thread-runtime/coordination'
import type { SavedThread } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option, Schema, Struct } from 'effect'
import type { SqlClient } from 'effect/sql'

import { refusedStart } from './agent-start.ts'
import { jsonDigest } from './json-digest.ts'
import type { ThreadCreation } from './thread-creation.ts'
import type { ThreadLookup } from './thread-lookup.ts'

export type Policy = ReturnType<typeof makeCoordination>

type CheckStart = ThreadCreation['Service']['checkAgent']

const isBranchName = Schema.is(Schema.requiredKey(Checkout.cases.NewWorktree.fields.name))

export const requestId = ({ threadId, runId, toolCallId }: ToolCallIdentity) =>
  InputId.make('request:' + jsonDigest([threadId, runId, toolCallId]))

type StartSpec =
  | typeof StartThread.Type
  | (BoardStart['peers'][number] & { readonly group: string })

const checkoutFor = (
  thread: SavedThread,
  { checkout, base, branch }: StartSpec,
): Checkout | undefined => {
  if (checkout === 'new') {
    return base ? { _tag: 'NewWorktree', base, ...(branch && { name: branch }) } : undefined
  }

  if (base || branch) {
    return undefined
  }

  return thread.project ? { _tag: 'Worktree', path: thread.cwd } : { _tag: 'Current' }
}

const invalid = () =>
  new ToolFailure({
    message:
      'Invalid thread request. Supply a task, a valid checkout and a base branch only for a new worktree.',
  })

export const threadStart = Effect.fnUntraced(function* (
  thread: SavedThread,
  project: string,
  inputId: InputId,
  input: StartSpec,
  check: CheckStart,
  source: ThreadId,
) {
  const { group } = input

  const request = yield* Schema.decodeUnknownEffect(CreateThread)({
    inputId,
    project,
    text: input.task,
    checkout: checkoutFor(thread, input),
    model: input.model ?? thread.model,
    thinking: input.thinking ?? thread.thinking,
    speed: input.speed ?? thread.speed,
    ...(group !== undefined && { group }),
  }).pipe(Effect.mapError(invalid))

  return yield* check(request, source)
})

const create = Effect.fnUntraced(function* (
  stored: ThreadLookup,
  policy: Policy,
  source: ThreadId,
  project: string,
  inputId: InputId,
  args: Schema.Json,
  check: CheckStart,
) {
  const input = yield* Schema.decodeUnknownEffect(StartThread)(args)
  const { branch } = input

  if (branch !== undefined && !isBranchName(branch)) {
    return yield* refusedStart(
      `${JSON.stringify(branch)} is not a valid branch name. Pass a name such as fix/login-form or omit branch.`,
    )
  }

  const found = yield* stored(source)

  if (Option.isNone(found)) {
    return yield* invalid()
  }

  const thread = found.value
  const { group } = input

  if (group !== undefined) {
    yield* policy.checkGroup(project, group).pipe(
      Effect.catchIf(
        ({ reason }) => reason === 'InvalidSettings',
        () =>
          Effect.fail(
            new ToolFailure({
              message: 'Unknown thread group. Use a group ID from tools.threads.',
            }),
          ),
      ),
    )
  }

  return {
    create: yield* threadStart(thread, project, inputId, input, check, source),
    ...Struct.pick(input, ['title']),
    target: ThreadId.make(crypto.randomUUID()),
    text: input.task,
    notify: input.notify ?? true,
  }
})

const message = Effect.fnUntraced(function* (
  policy: Policy,
  source: ThreadId,
  inputId: InputId,
  args: Schema.Json,
) {
  const { thread: target, text, notify } = yield* Schema.decodeUnknownEffect(MessageThread)(args)

  yield* policy.access(source, target)

  yield* Schema.decodeUnknownEffect(SubmitThreadInput)({ id: target, inputId, text })

  return { target, text, notify: notify ?? true }
})

export const planRequest = Effect.fnUntraced(function* (
  stored: ThreadLookup,
  policy: Policy,
  identity: ToolCallIdentity,
  name: string,
  args: Schema.Json,
  check: CheckStart,
) {
  const { threadId: source, runId, toolCallId } = identity
  const { project } = yield* policy.access(source)
  const request = requestId(identity)

  const details =
    name === 'start_thread'
      ? yield* create(stored, policy, source, project, request, args, check)
      : yield* message(policy, source, request, args)

  return {
    project,
    event: { _tag: 'ThreadRequested', request, toolCallId, runId, ...details } as const,
  }
})

export const recordedRequest = (events: ReadonlyArray<ThreadEvent>, request: string) =>
  events.find(
    (event): event is ThreadRequest =>
      event._tag === 'ThreadRequested' && event.request === request,
  )

export const recordedOutcome = (events: ReadonlyArray<ThreadEvent>, request: string) =>
  events.find(
    (event): event is Extract<ThreadEvent, { _tag: 'ThreadRequestClosed' }> =>
      event._tag === 'ThreadRequestClosed' && event.request === request,
  )

export const requestSources = (sql: SqlClient.SqlClient) =>
  sql<{ readonly source: ThreadId; readonly project: string }>`
  SELECT DISTINCT e.thread_id AS source, COALESCE(t.project,t.cwd) AS project
  FROM thread_events AS e INDEXED BY thread_events_requests JOIN threads t ON e.thread_id=t.id
  WHERE ${requestedEvent(sql)}
`
