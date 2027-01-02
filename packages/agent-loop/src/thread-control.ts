import type { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Deferred, Effect, RcMap, Semaphore, TxReentrantLock } from 'effect'

import type { CodeModeCells } from './code-mode-cells.ts'
import type { Run, Streaming } from './run-response.ts'

type Idle = { readonly _tag: 'Idle' }

type Settling = {
  readonly _tag: 'Settling'
  readonly run: Run
  readonly stop: Streaming['stop']
  readonly notice: Streaming['notice']
}

type Ended = { readonly _tag: 'Ended'; readonly run: Run }

type RunPhase = Idle | Streaming | Settling | Ended

export type ThreadControl = {
  readonly gate: Semaphore.Semaphore
  readonly runner: Semaphore.Semaphore
  phase: RunPhase
}

export const idle: Idle = { _tag: 'Idle' }

export const pendingInterrupt = ({ phase }: ThreadControl, run: Run) =>
  'stop' in phase && phase.run.id === run.id && !Deferred.isDoneUnsafe(phase.stop)
    ? phase.stop
    : run.cancel

export const takesInput = ({ phase }: ThreadControl) =>
  'stop' in phase && !Deferred.isDoneUnsafe(phase.run.cancel)

export const interruptResponse = (control: ThreadControl) =>
  'stop' in control.phase ? Deferred.succeed(control.phase.stop, undefined) : Effect.void

export const signalNotice = (control: ThreadControl) =>
  'notice' in control.phase ? Deferred.succeed(control.phase.notice, undefined) : Effect.void

export const makeControl = Effect.sync((): ThreadControl => ({
  gate: Semaphore.makeUnsafe(1),
  runner: Semaphore.makeUnsafe(1),
  phase: idle,
}))

export const guardedControl =
  (threads: RcMap.RcMap<ThreadId, ThreadControl>) =>
  <A, E>(threadId: ThreadId, use: (control: ThreadControl) => Effect.Effect<A, E>) =>
    Effect.scoped(
      Effect.flatMap(RcMap.get(threads, threadId), (control) =>
        control.gate.withPermit(Effect.uninterruptible(Effect.suspend(() => use(control)))),
      ),
    )

export const closeInterruptedRun = Effect.fnUntraced(function* (
  threadId: ThreadId,
  { phase }: ThreadControl,
  pausedRuns: Map<ThreadId, Run>,
  cells: CodeModeCells['Service'],
) {
  if (phase._tag === 'Idle') {
    return
  }

  const { run } = phase
  const cancelled = Deferred.isDoneUnsafe(run.cancel)

  if (pausedRuns.get(threadId) === run && !cancelled) {
    return
  }

  pausedRuns.delete(threadId)

  yield* cells.closeRun({ threadId, runId: run.id }, cancelled ? 'Cancelled' : 'Interrupted')
})

export const makeRun = (id: RunId, history: ReadonlyArray<ThreadEvent>, done: Run['done']) =>
  Effect.gen(function* () {
    const lock = yield* TxReentrantLock.make()
    const cancel = yield* Deferred.make<void>()
    const callIds = new Set<ToolCallId>()

    for (const event of history) {
      if (event._tag === 'ItemCompleted' && event.runId === id && event.item._tag === 'ToolCall') {
        callIds.add(event.item.toolCallId)
      }
    }

    return { id, lock, cancel, callIds, done } satisfies Run
  })
