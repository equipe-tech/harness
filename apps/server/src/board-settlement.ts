import { workerInput } from '@harness/agent-loop/task-delegation'
import {
  openCommandSessions,
  recoverCells,
  recoveryEvents,
} from '@harness/agent-loop/thread-projections'
import { projectRunTasks, projectThreadRun } from '@harness/agent-loop/thread-status'
import { readSavedHistory } from '@harness/agent-loop/thread-store'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import { quotedJson } from '@harness/contracts/quoted-text'
import type { NestedToolCall, ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

type Events = ReadonlyArray<ThreadEvent>

type BoardWork = {
  readonly open: ReadonlyArray<string>
  readonly uncertain: ReadonlyArray<string>
}

export type BoardActivity = Pick<ThreadAuthority, 'running'> & {
  readonly commandIds: (thread: ThreadId) => Effect.Effect<ReadonlySet<number> | undefined>
}

type Member = {
  readonly threadId: ThreadId
  readonly events: Events
  readonly since: number
  readonly call?: ToolCallIdentity
}

const merged = (parts: ReadonlyArray<BoardWork>): BoardWork => ({
  open: [...new Set(parts.flatMap(({ open }) => open))],
  uncertain: [...new Set(parts.flatMap(({ uncertain }) => uncertain))],
})

const listsCommands = Schema.is(Schema.Struct({ action: Schema.Literal('list') }))

const readOnlyCall = (call: NestedToolCall) =>
  call.name === 'read' || (call.name === 'background_command' && listsCommands(call.arguments))

const startedCommands = (events: Events) =>
  new Map(
    events.flatMap((event) => {
      if (event._tag !== 'CommandSessionOpened') {
        return []
      }

      const name = event.background?.name

      return [
        [
          event.sessionId,
          name ? `command ${quotedJson(name)}` : `command ${event.sessionId}`,
        ] as const,
      ]
    }),
  )

const commandWork = (events: Events, since: number, held?: ReadonlySet<number>): BoardWork => {
  const recent = events.filter(({ sequence }) => sequence > since)
  const live = openCommandSessions(events)

  const closedAsLost = new Set(
    recent.flatMap((event) =>
      event._tag === 'CommandSessionClosed' && event.reason === 'Lost' ? [event.sessionId] : [],
    ),
  )

  const open: Array<string> = []
  const uncertain: Array<string> = []

  for (const [id, command] of startedCommands(recent)) {
    const orphaned = live.has(id) && held?.has(id) === false

    if (orphaned || closedAsLost.has(id)) {
      uncertain.push(`${command}, lost before it reported a result`)
    } else if (live.has(id)) {
      open.push(command)
    }
  }

  return { open, uncertain }
}

const interruptions = new Map([
  ['InterruptedByRestart', 'interrupted by a restart'],
  ['Cancelled', 'cancelled before it reported a result'],
])

const interruptedCalls = (events: Events) => {
  const calls = new Map<string, NestedToolCall>()

  return events.flatMap((event) => {
    if (event._tag === 'ToolCallStarted' && event.nested) {
      calls.set(event.toolCallId, event.nested)
    }

    const reason = event._tag === 'ToolCallFinished' && interruptions.get(event.outcome._tag)
    const call = reason && calls.get(event.toolCallId)

    return call && !readOnlyCall(call) ? [`${call.name} call, ${reason}`] : []
  })
}

const callWork = (events: Events, since: number, call?: ToolCallIdentity): BoardWork => {
  const recent = events.filter(({ sequence }) => sequence > since)

  const pending = [
    ...recoverCells(recent).flatMap((event) => ('runId' in event ? [event] : [])),
    ...recoveryEvents(recent).filter(
      ({ nested, runId, toolCallId }) =>
        nested || runId !== call?.runId || toolCallId !== call.toolCallId,
    ),
  ]

  const active = pending.filter(({ runId }) => runId === call?.runId)
  const stale = pending.length > active.length ? ['tool calls that never reported a result'] : []

  return {
    open: active.length ? ['tool calls or scripts of this run'] : [],
    uncertain: [...interruptedCalls(recent), ...stale],
  }
}

const deliveryState = (history: Events, inputId: InputId, withdrawn: ReadonlySet<InputId>) => {
  const receipt = history.filter((event) => 'inputId' in event && event.inputId === inputId)
  const last = receipt.at(-1)

  if (!last) {
    return withdrawn.has(inputId) ? 'Settled' : 'Uncertain'
  }

  if (last._tag === 'InputWithdrawn') {
    return 'Settled'
  }

  if (!('runId' in last)) {
    return 'Open'
  }

  const end = history.find(
    (event) =>
      (event._tag === 'RunEnded' || event._tag === 'RunCancelled') &&
      event.runId === last.runId &&
      event.sequence > last.sequence,
  )

  return end ? 'Settled' : 'Uncertain'
}

const deliveryStates = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  thread: ThreadId,
  worker: ThreadId,
  history: Events,
  inputs: ReadonlySet<InputId>,
) {
  const withdrawals = yield* sql<{ readonly inputId: InputId }>`
    SELECT input_id AS inputId FROM board_worker_withdrawals
    WHERE thread_id = ${thread} AND worker = ${worker}
  `

  const withdrawn = new Set(withdrawals.map(({ inputId }) => inputId))

  return new Set(Array.from(inputs, (id) => deliveryState(history, id, withdrawn)))
})

const delegatedNow = ({ events, call }: Member, worker: ThreadId) =>
  call !== undefined &&
  projectRunTasks(events, call.runId).open.some(({ task }) => task.worker === worker)

const receivedWork = (
  history: Events,
  inputs: ReadonlySet<InputId>,
  held: ReadonlySet<number> | undefined,
) => {
  const received = history.find((event) => 'inputId' in event && inputs.has(event.inputId))
  const since = received?.sequence ?? Infinity

  const work = merged([commandWork(history, since, held), callWork(history, since)])

  return { ...work, unfinished: received && projectThreadRun(history).runId !== undefined }
}

const workerWork = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { running, commandIds }: BoardActivity,
  member: Member,
  worker: ThreadId,
  calls: ReadonlyArray<{ readonly inputId: InputId }>,
) {
  const [row] = yield* sql<{ readonly title: string | null }>`
    SELECT title FROM threads WHERE id = ${worker}
  `

  const name = `worker ${quotedJson(row?.title ?? worker)}`

  if (running.has(worker) || delegatedNow(member, worker)) {
    return { open: [name], uncertain: [] }
  }

  const history = yield* readSavedHistory(sql)(worker)

  const inputs = new Set(calls.map(({ inputId }) => inputId))
  const states = yield* deliveryStates(sql, member.threadId, worker, history, inputs)

  if (states.has('Open')) {
    return { open: [name], uncertain: [] }
  }

  const work = receivedWork(history, inputs, yield* commandIds(worker))
  const unfinished = work.unfinished || states.has('Uncertain')

  return {
    open: work.open.map((item) => `${item} of ${name}`),
    uncertain: [
      ...work.uncertain.map((item) => `${item}, in ${name}`),
      ...(unfinished ? [`${name}, stopped without a confirmed result`] : []),
    ],
  }
})

export const boardWork = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  activity: BoardActivity,
  member: Member,
) {
  const { threadId, events, since, call } = member

  const held = call ? undefined : yield* activity.commandIds(threadId)

  const delegated = events.flatMap((event) =>
    (event._tag === 'TaskDelegated' || event._tag === 'WorkerMessaged') && event.sequence > since
      ? [workerInput(event)]
      : [],
  )

  const workers = yield* Effect.forEach(
    Map.groupBy(delegated, ({ worker }) => worker),
    ([worker, calls]) => workerWork(sql, activity, member, worker, calls),
  )

  return merged([commandWork(events, since, held), callWork(events, since, call), ...workers])
})
