import type {
  BoardGoal,
  BoardProposal,
  BoardReceipt,
  BoardRecover,
  BoardStart,
} from '@harness/contracts/board'
import type { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { Question } from '@harness/contracts/question'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { TurnItem } from '@harness/contracts/turn-item'
import { Context, Effect, HashMap, HashSet, Option, Schema } from 'effect'

import { callRecoveryDraft, emptyCallRecovery } from './call-recovery.ts'
import type { CallRecovery } from './call-recovery.ts'
import { callKey } from './cell-collection.ts'
import type { AppendGuard } from './database-protocol.ts'
import { operationalState } from './history-lineage.ts'
import { waitThreadName } from './operational-state.ts'
import type { InvitationAccess } from './run-authority.ts'
import { ToolFailure } from './tool-registry.ts'
import type { ToolCallIdentity } from './tool-registry.ts'

type WaitReply = {
  readonly content: string
  readonly guard: Extract<AppendGuard, { readonly coordination: unknown }>
}

export type CoordinationAccess = 'Requests' | 'Room' | 'Board'

type TeamConfirmation = {
  readonly _tag: 'Confirm'
  readonly question: Question
  readonly proposal: BoardProposal
}

type TeamOpening = TeamConfirmation | { readonly _tag: 'Opened'; readonly receipt: BoardReceipt }

type PeerStart = TeamConfirmation | { readonly _tag: 'Saved'; readonly content: string }

export type TeamReply = TeamOpening | PeerStart

export const openTeamName = 'open_team'
export const startPeersName = 'start_peers'
export const boardName = 'board'
export const planBoardName = 'plan_board'
export const workBoardName = 'work_board'
export const invitePeerName = 'invite_peer'

export const isTeamProposal = (name: string) => name === openTeamName || name === startPeersName

export const boardCalls: ReadonlySet<string> = new Set([
  boardName,
  planBoardName,
  workBoardName,
  invitePeerName,
])

export class ThreadCoordination extends Context.Service<
  ThreadCoordination,
  {
    readonly allowed: (thread: ThreadId, run: RunId) => Effect.Effect<false | CoordinationAccess>
    readonly canResumeInvitation?: InvitationAccess
    readonly openTeam?: (
      identity: ToolCallIdentity,
      goal: BoardGoal,
    ) => Effect.Effect<TeamOpening, ToolFailure>
    readonly recoverAttempt?: (
      identity: ToolCallIdentity,
      command: BoardRecover,
    ) => Effect.Effect<TeamOpening, ToolFailure>
    readonly startPeers?: (
      identity: ToolCallIdentity,
      command: BoardStart,
    ) => Effect.Effect<PeerStart, ToolFailure>
    readonly wait?: (
      source: ThreadId,
      request: string,
    ) => Effect.Effect<WaitReply | undefined, ToolFailure>
    readonly execute: (
      identity: ToolCallIdentity,
      name: string,
      args: Schema.Json,
    ) => Effect.Effect<string, ToolFailure>
  }
>()('@harness/agent-loop/ThreadCoordination') {}

const authorizedCoordination = Effect.fnUntraced(function* (
  service: ThreadCoordination['Service'] | undefined,
  identity: ToolCallIdentity,
  name: string,
) {
  const access = service && (yield* service.allowed(identity.threadId, identity.runId))

  if (
    !service ||
    !access ||
    isTeamProposal(name) ||
    (boardCalls.has(name) && (access !== 'Board' || identity.nested))
  ) {
    return yield* new ToolFailure({ message: 'Thread coordination is unavailable for this run.' })
  }

  return service
})

export const executeCoordination = (
  service: ThreadCoordination['Service'] | undefined,
  identity: ToolCallIdentity,
  name: string,
  args: Schema.Json,
) =>
  Effect.flatMap(authorizedCoordination(service, identity, name), (authorized) =>
    authorized.execute(identity, name, args),
  )

export { waitThreadName }

export const retiredWaitError =
  'wait_thread no longer exists. End your turn. Harness wakes you with the outcome of each request sent with notify.'

export const WaitThread = Schema.Struct({ request: Schema.NonEmptyString })

export const threadWaitReplies = Effect.fnUntraced(function* (
  service: ThreadCoordination['Service'] | undefined,
  identity: ToolCallIdentity,
  request: string,
) {
  const authorized = yield* authorizedCoordination(service, identity, waitThreadName)

  if (authorized.wait) {
    return yield* authorized.wait(identity.threadId, request)
  }

  const content = yield* authorized.execute(identity, waitThreadName, { request })

  return content === 'pending' ? undefined : { content, guard: undefined }
})

export const decodeThreadWait = Schema.decodeUnknownOption(WaitThread, {
  onExcessProperty: 'error',
})

type ThreadWait = {
  readonly runId: RunId
  readonly toolCallId: ToolCallId
  readonly request: string
}

const callsForHistory = (events: ReadonlyArray<ThreadEvent>) => {
  const state = operationalState(events)

  if (state) {
    return state.calls
  }

  const calls = callRecoveryDraft(emptyCallRecovery)

  events.forEach(calls.advance)

  return calls.publish()
}

const waitArguments = (item: TurnItem | undefined) =>
  item?._tag === 'ToolCall' && item.name === waitThreadName
    ? decodeThreadWait(item.arguments)
    : Option.none()

function* openWaits({ items, live, ended }: CallRecovery) {
  for (const [key, { latest }] of live) {
    const { runId, toolCallId } = latest

    if (latest.nested || HashSet.has(ended, runId)) {
      continue
    }

    const call = items.get(key)?.at(-1)?.event
    const args = waitArguments(call?.item)

    if (call && Option.isSome(args)) {
      yield {
        responseId: call.responseId,
        wait: { runId, toolCallId, request: args.value.request },
      }
    }
  }
}

export const pendingThreadWaits = (
  events: ReadonlyArray<ThreadEvent>,
): ReadonlyArray<ThreadWait> => {
  const state = operationalState(events)

  if (state !== undefined && HashSet.isEmpty(state.waitRuns)) {
    return []
  }

  return Array.from(openWaits(state ? state.calls : callsForHistory(events)), ({ wait }) => wait)
}

export const latestResponseSequence = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const state = operationalState(events)

  if (state !== undefined) {
    return Option.getOrElse(HashMap.get(state.latestResponse, runId), () => 0)
  }

  return (
    events.findLast(
      (event) =>
        (event._tag === 'ResponseEnded' || event._tag === 'ItemCompleted') && event.runId === runId,
    )?.sequence ?? 0
  )
}

type WaitResult = {
  readonly sequence: number
  readonly cancelled: boolean
  started?: number
}

const recordProgress = (
  event: ThreadEvent,
  results: Map<ToolCallId, WaitResult>,
  since: number,
) => {
  if (event._tag === 'ToolCallFinished' && !event.nested && event.sequence > since) {
    results.set(event.toolCallId, {
      sequence: event.sequence,
      cancelled: event.outcome._tag === 'Cancelled',
    })
  }

  if (event._tag === 'ToolCallStarted' && !event.nested) {
    const result = results.get(event.toolCallId)

    if (result) {
      result.started = event.sequence
    }
  }
}

const matchWait = (
  { item, runId, responseId }: Extract<ThreadEvent, { _tag: 'ItemCompleted' }>,
  results: Map<ToolCallId, WaitResult>,
  since: number,
) => {
  if (item._tag !== 'ToolCall') {
    return undefined
  }

  const { toolCallId } = item
  const result = results.get(toolCallId)
  const args = waitArguments(item)

  results.delete(toolCallId)

  if (result?.started === undefined || Option.isNone(args)) {
    return undefined
  }

  return {
    key: callKey(runId, toolCallId),
    request: args.value.request,
    toolCallId,
    responseId,
    sequence: result.sequence,
    cancelled: result.cancelled,
    late: result.started < since && !result.cancelled,
  }
}

const hasWaitRun = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const state = operationalState(events)

  return state === undefined || HashSet.has(state.waitRuns, runId)
}

export const unseenThreadWaits = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  since: number,
) => {
  if (!hasWaitRun(events, runId)) {
    return []
  }

  const results = new Map<ToolCallId, WaitResult>()
  const replies = []

  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]

    if (!event || (event.sequence <= since && results.size === 0)) {
      break
    }

    if (!('runId' in event) || event.runId !== runId) {
      continue
    }

    if (event._tag === 'ItemCompleted') {
      const reply = matchWait(event, results, since)

      if (reply) {
        replies.push(reply)
      }
    } else {
      recordProgress(event, results, since)
    }
  }

  return replies
}

export const invitationPrefix = 'invitation:'

export const isInvitationWait = (history: ReadonlyArray<ThreadEvent>, request: string) =>
  request.startsWith(invitationPrefix) ||
  history.some(
    (event) =>
      event._tag === 'ThreadRequested' &&
      event.request === request &&
      event.invitation !== undefined,
  )

export const onlyInvitationReplies = (
  history: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  input: number,
) => {
  if (!hasWaitRun(history, runId)) {
    return false
  }

  const since = Math.max(input, latestResponseSequence(history, runId))
  const replies = unseenThreadWaits(history, runId, since)

  return replies.length > 0 && replies.every(({ request }) => isInvitationWait(history, request))
}

export const threadWaitReady = (history: ReadonlyArray<ThreadEvent>, runId: RunId): boolean => {
  const since = latestResponseSequence(history, runId)

  const replies = unseenThreadWaits(history, runId, since).filter(
    ({ request }) => !isInvitationWait(history, request),
  )

  if (replies.length === 0) {
    return false
  }

  const calls = callsForHistory(history)

  if (HashSet.has(calls.ended, runId)) {
    return false
  }

  const blocked = new Set(
    replies.flatMap(({ responseId, cancelled }) => (cancelled ? [responseId] : [])),
  )

  for (const { responseId, wait } of openWaits(calls)) {
    if (wait.runId === runId && !isInvitationWait(history, wait.request)) {
      blocked.add(responseId)
    }
  }

  return replies.some(({ responseId }) => !blocked.has(responseId))
}
