import type { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Deferred, Effect, Semaphore, TxReentrantLock } from 'effect'

import type { CodeModeCells } from './code-mode-cells.ts'
import type { ModelRequest, ProviderError } from './model-provider.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'
import type { makeToolPipeline } from './tool-pipeline.ts'

export type Run = {
  readonly id: RunId
  readonly lock: TxReentrantLock.TxReentrantLock
  readonly cancel: Deferred.Deferred<void>
  readonly authorize: Effect.Effect<boolean, ThreadStoreError>
  readonly done: Deferred.Deferred<void>
  readonly callIds: Set<ToolCallId>
}

export type Streaming = {
  readonly _tag: 'Streaming'
  readonly run: Run
  readonly request: ModelRequest
  readonly rebuild: Effect.Effect<
    { readonly request: ModelRequest; readonly history: ReadonlyArray<ThreadEvent> } | undefined,
    ThreadStoreError | ProviderError
  >
  readonly pendingWorkers: ReadonlySet<ThreadId>
  readonly stop: Deferred.Deferred<void>
  readonly compactedForOverflow: boolean
  readonly withheldForRejection: boolean
  readonly retries: number
  readonly startAt: number
  readonly executeCall: ReturnType<typeof makeToolPipeline>
}

type Idle = { readonly _tag: 'Idle' }

type Settling = {
  readonly _tag: 'Settling'
  readonly run: Run
  readonly stop: Streaming['stop']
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

export const interruptResponse = (control: ThreadControl) =>
  'stop' in control.phase ? Deferred.succeed(control.phase.stop, undefined) : Effect.void

export const makeControl = Effect.sync((): ThreadControl => ({
  gate: Semaphore.makeUnsafe(1),
  runner: Semaphore.makeUnsafe(1),
  phase: idle,
}))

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

export const makeRun = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  id: RunId,
  history: ReadonlyArray<ThreadEvent>,
  done: Run['done'],
) =>
  Effect.gen(function* () {
    const lock = yield* TxReentrantLock.make()
    const cancel = yield* Deferred.make<void>()
    const callIds = new Set<ToolCallId>()

    for (const event of history) {
      if (event._tag === 'ItemCompleted' && event.runId === id && event.item._tag === 'ToolCall') {
        callIds.add(event.item.toolCallId)
      }
    }

    return {
      id,
      lock,
      cancel,
      callIds,
      done,
      authorize: Effect.suspend(() => store.isRunActive(threadId, id)),
    } satisfies Run
  })
