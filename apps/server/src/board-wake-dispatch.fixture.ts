import { expect } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { InputId, ResponseId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Layer, Stream } from 'effect'
import type { Statement } from 'effect/sql'

import { scriptedProvider, stop } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { dispatched, reviewer } from './board-dispatch.fixture.ts'
import { makeInterruptedRuns } from './interrupted-runs.ts'
import { pollUntil } from './scenario.test-utils.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { userStops, withdrawn } from './thread-requests.events.fixture.ts'
import { makeThreadRequests } from './thread-requests.ts'

const toolCallId = ToolCallId.make('listen')
const responseId = ResponseId.make('response')
const condition = { until: 'Ready' } as const

export const parkReady = Effect.fnUntraced(function* (
  { store, board }: Effect.Success<typeof dispatched>,
  identity: ReturnType<Effect.Success<typeof dispatched>['plan']>,
) {
  const { threadId, runId, toolCallId } = identity

  yield* store.append(threadId, {
    _tag: 'ItemCompleted',
    runId,
    responseId,
    item: { _tag: 'ToolCall', name: 'wait_board', toolCallId, arguments: condition },
  })

  yield* board.parkBoard(identity, condition, {
    _tag: 'ResponseEnded',
    runId,
    responseId,
    decision: 'Continue',
    model: 'stub',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    promptCharacters: 0,
  })
})

export const readyPeer = Effect.gen(function* () {
  const room = yield* dispatched
  const { target, receipt, accepted, board, plan, objective, asSource, asTarget, store } = room
  const identity = { threadId: target, runId: reviewer, toolCallId }

  yield* store.appendBatch(target, [receipt, accepted])

  yield* asTarget(parkReady(room, identity))

  yield* asSource(
    board.mutate(plan('plan'), {
      objective,
      revision: 2,
      action: { _tag: 'Create', title: 'Review', expected: 'Findings', needs: [] },
    }),
  )

  return { ...room, charge: asTarget(board.resumeBoard(identity)) }
})

export const inputId = InputId.make('continue')
export const wake = { board: reviewer, toolCallId, phase: 'Consumed' } as const

export const continuation = {
  _tag: 'InputQueued',
  inputId,
  continuation: true,
  mayNotify: true,
  delivery: 'Interrupt',
  text: '',
  attachments: [],
  mentions: [],
} as const

export const charged = Effect.gen(function* () {
  const room = yield* readyPeer

  expect(yield* room.charge).toBe(true)

  return room
})

export const recovery = Effect.fnUntraced(function* (
  prepare: Effect.Effect<void> = Effect.void,
  existing?: Effect.Success<typeof charged>,
  first?: Parameters<typeof scriptedProvider>[0][number],
) {
  const room = existing ?? (yield* charged)
  const { database, target, source, identity, store, sql } = room
  const authority = yield* makeThreadAuthority
  const { service } = yield* makeThreadRequests(database, authority, undefined, true)
  const turns: Array<string> = []

  const provider = scriptedProvider([
    ...(first ? [first] : []),
    () =>
      Stream.suspend(() => {
        turns.push('started')

        return stop()
      }),
  ])

  const layer = threadExecutionLayer(
    database,
    authority,
    () => provider.layer,
    undefined,
    room.directory,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      ...service,
      allowed: (thread, run) => service.allowed(thread, run).pipe(Effect.tap(() => prepare)),
      resumeBoard: () => Effect.die('Never debit an already consumed result.'),
    },
  )

  const execution = Context.get(
    yield* Layer.build(layer.pipe(Layer.provide(BunServices.layer))),
    ThreadExecution,
  )

  const released = pollUntil(store.read(target), () => !execution.agentBusy(target))
  const resume = execution.resumeAgent(target, wake)
  const submit = execution.submit({ id: target, inputId, text: '', continuation: true })
  const cancel = store.append(source, userStops(identity.runId))
  const withdraw = store.append(source, withdrawn(room.receipt.inputId))
  const debit = sql`SELECT count(*) FROM room_wakes WHERE id<0`.values

  return { ...room, execution, provider, turns, resume, submit, released, cancel, withdraw, debit }
})

export const fullWake = Effect.fnUntraced(function* (room: Effect.Success<typeof charged>) {
  const { plan, asSource, board } = room
  const wait = plan('control')

  yield* asSource(parkReady(room, wait))

  expect(yield* asSource(board.resumeBoard(wait))).toBe(true)

  return wait
})

type Stage = 'accepted' | 'partial' | 'retry' | 'interrupted retry'

export const savedProgress = (runId: RunId, stage: Stage): ReadonlyArray<ThreadEventData> => {
  if (stage === 'accepted') {
    return []
  }

  const partial = {
    _tag: 'ItemCompleted',
    responseId: ResponseId.make('partial'),
    runId,
    item: { _tag: 'AssistantText', text: 'Partial response' },
  } as const

  if (stage === 'partial') {
    return [partial]
  }

  const scheduled = {
    _tag: 'ResponseRetryScheduled',
    runId,
    responseId: partial.responseId,
    reason: 'TransportFailed',
    attempt: 1,
    retryAt: 0,
  } as const

  return stage === 'retry'
    ? [partial, scheduled]
    : [partial, scheduled, { ...partial, responseId: ResponseId.make('second') }]
}

export const restartWake = Effect.fnUntraced(function* (
  full: boolean,
  note: boolean,
  stage: Stage,
  pause: Effect.Effect<void> = Effect.void,
) {
  const room = yield* recovery(pause)
  const { store, target, execution, database, receipt } = room

  const { threadId: id, runId } = full
    ? yield* fullWake(room)
    : { threadId: target, runId: reviewer }

  const { mayNotify: _mayNotify, ...direct } = continuation

  if (note) {
    yield* store.appendBatch(id, [
      full ? { ...direct, mayCoordinate: true } : continuation,
      { _tag: 'InputAccepted', runId, inputId },
    ])
  }

  const progress = savedProgress(runId, stage)

  if (progress.length) {
    yield* store.appendBatch(id, progress)
  }

  if (!note && !full) {
    yield* execution.resumeAcceptedAgent(id, receipt.inputId, Effect.void)
  } else {
    const startup = yield* makeInterruptedRuns(database, () => false)

    yield* startup.resume({
      agentBusy: (thread) => thread !== id || execution.agentBusy(thread),
      continueRun: execution.continueRun,
    })
  }

  return { ...room, id, runId, released: pollUntil(store.read(id), () => !execution.agentBusy(id)) }
})

export const dispatchBarrier = () => {
  const marker = ThreadId.make('dispatch-barrier')
  const first = Deferred.makeUnsafe<void>()
  let reached = Deferred.makeUnsafe<void>()

  const probe: Statement.Transformer = (statement) => {
    const [query, params] = statement.compile()

    if (query.includes('FROM board_waits w JOIN threads')) {
      Deferred.doneUnsafe(params.includes(marker) ? reached : first, Effect.void)
    }

    return Effect.succeed(statement)
  }

  const pass = Effect.fnUntraced(function* ({
    execution,
  }: {
    readonly execution: Pick<ThreadExecution['Service'], 'changes'>
  }) {
    reached = Deferred.makeUnsafe<void>()

    execution.changes.recheckBoard({ thread: marker })

    yield* Deferred.await(reached)
  })

  return {
    probe,
    started: Deferred.await(first),
    drain: (server: Parameters<typeof pass>[0]) => Effect.replicateEffect(pass(server), 2),
  }
}
