import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Clock, Deferred, Duration, Effect, Option } from 'effect'

import type { CodeModeCells } from './code-mode-cells.ts'
import { appendHistory } from './history-lineage.ts'
import type { ModelProvider, ProviderError } from './model-provider.ts'
import { recoverResponse } from './response-recovery.ts'
import type { OpenResponse } from './response-recovery.ts'
import { retriesAfter } from './response-retry.ts'
import type { AccountChoice } from './run-account.ts'
import { runDecisionExecution } from './run-decision-execution.ts'
import { advanceRun, resumeRun } from './run-decision.ts'
import { endOnFailure, recordOpenRunPause, responseFailure } from './run-failure.ts'
import { recoverRun } from './run-recovery.ts'
import type { runStartReader } from './run-recovery.ts'
import { validateRequest } from './run-request.ts'
import type { makeModelRequest } from './run-request.ts'
import type { makeResponseRunner, Settled } from './run-response.ts'
import { releaseForWait, settleWaits } from './run-waits.ts'
import { closeInterruptedRun, idle, makeRun, pendingInterrupt } from './thread-control.ts'
import type { Run, Streaming, ThreadControl } from './thread-control.ts'
import { activeRun } from './thread-projections.ts'
import { projectPendingCalls, projectThreadRun } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'
import type { ToolOutcomeProjection } from './tool-pipeline.ts'
import { collectWorkerReplies } from './worker-replies.ts'

export type RunPorts = {
  readonly store: ThreadStore['Service']
  readonly cells: CodeModeCells['Service']
  readonly accounts: AccountChoice
  readonly project: ToolOutcomeProjection
  readonly prepareRequest: ReturnType<typeof makeModelRequest>
  readonly streamResponse: ReturnType<typeof makeResponseRunner>
  readonly releaseSession: ModelProvider['Service']['releaseSession']
  readonly discardExchange: (threadId: ThreadId) => Effect.Effect<void>
  readonly toolsFor: (
    threadId: ThreadId,
    run: Run,
    history: ReadonlyArray<ThreadEvent>,
    interrupt: () => Streaming['stop'],
  ) => Streaming['executeCall']
}

type Runtime = RunPorts & {
  readonly pausedRuns: Map<ThreadId, Run>
  readonly readRunStart: Effect.Success<ReturnType<typeof runStartReader>>
}

export const runThread = (runtime: Runtime, threadId: ThreadId, control: ThreadControl) => {
  const { store, cells, accounts, prepareRequest, streamResponse, pausedRuns, readRunStart } =
    runtime

  const { gate } = control
  const done = Deferred.makeUnsafe<void>()

  const withReplies = (history: ReadonlyArray<ThreadEvent>) =>
    collectWorkerReplies(store, threadId, history, runtime.project)

  const failRun = (run: Run, error: ProviderError) =>
    Effect.gen(function* () {
      yield* store.settle(threadId)

      if (yield* endOnFailure(store, threadId, run.id, error)) {
        control.phase = { _tag: 'Ended', run }
      } else if (yield* cells.hasRun({ threadId, runId: run.id })) {
        pausedRuns.set(threadId, run)
      }

      return yield* error
    })

  const responseTools = (run: Run, history: ReadonlyArray<ThreadEvent>) => ({
    pendingWorkers: new Set(projectPendingCalls(history, run.id).map(({ worker }) => worker)),
    executeCall: runtime.toolsFor(threadId, run, history, () => pendingInterrupt(control, run)),
  })

  const openResponse: OpenResponse = (run, history, input, requestStart) =>
    Effect.gen(function* () {
      const { overflow: _overflow, fresh: _fresh, ...attempt } = requestStart
      const stop = Deferred.makeUnsafe<void>()

      const prepared = yield* validateRequest(
        store,
        prepareRequest,
        threadId,
        run,
        history,
        input,
        requestStart,
      ).pipe(Effect.catchTag('ProviderError', (error) => failRun(run, error)))

      if (!prepared) {
        return yield* leave(run)
      }

      const phase: Streaming = {
        _tag: 'Streaming',
        run,
        request: prepared.request,
        rebuild: prepared.rebuild,
        stop,
        ...attempt,
        ...responseTools(run, prepared.history),
      }

      control.phase = phase

      return phase
    })

  const { startRun, proceed, leave } = runDecisionExecution({
    threadId,
    done,
    control,
    cells,
    store,
    openResponse,
  })

  const start = gate.withPermit(
    Effect.uninterruptible(
      Effect.gen(function* () {
        const events = yield* readRunStart(threadId)
        const { runId, failure } = projectThreadRun(events)
        const paused = pausedRuns.get(threadId)
        const resumed = paused?.id === runId ? paused : undefined
        const recovered = resumed ? [] : yield* recoverRun(store, threadId, events)

        const history = yield* withReplies(appendHistory(events, recovered))

        const current = projectThreadRun(history)
        const action = resumeRun(history, current.runId, failure !== undefined)

        if (action._tag === 'Idle' || action._tag === 'Park') {
          return idle
        }

        if (action._tag === 'Start') {
          return yield* startRun(history, action.input)
        }

        const run =
          resumed?.id === action.runId
            ? { ...resumed, done }
            : yield* makeRun(store, threadId, action.runId, history, done)

        const phase = yield* proceed(run, history, action, 0)

        pausedRuns.delete(threadId)

        return phase
      }),
    ),
  )

  const recoverOrFail = recoverResponse(store, threadId, openResponse, failRun, accounts)

  const continueRun = Effect.fnUntraced(function* (phase: Streaming, settled: Settled) {
    const { run } = phase
    const saved = yield* store.readForRun(threadId)
    const history = phase.pendingWorkers.size > 0 ? yield* withReplies(saved) : saved

    if (!Option.contains(activeRun(history), run.id)) {
      return yield* leave(run)
    }

    const action = advanceRun(history, run.id, settled.decision)

    return yield* proceed(run, history, action, retriesAfter(settled.ended, phase.retries))
  })

  const launch = Effect.fnUntraced(function* (phase: Streaming) {
    const { startAt, run, stop } = phase

    if (startAt > 0) {
      const remaining = startAt - (yield* Clock.currentTimeMillis)

      if (remaining > 0) {
        yield* Effect.raceFirst(Effect.sleep(Duration.millis(remaining)), Deferred.await(stop))
      }
    }

    const moved = yield* store.settle(threadId)

    if (Deferred.isDoneUnsafe(stop)) {
      return phase
    }

    if (!moved && !startAt && (yield* run.authorize)) {
      return phase
    }

    const revised =
      moved || startAt ? yield* Effect.raceFirst(phase.rebuild, Deferred.await(stop)) : undefined

    return yield* gate.withPermit(
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (Deferred.isDoneUnsafe(stop)) {
            return phase
          }

          if (!revised || !(yield* run.authorize)) {
            return yield* leave(run)
          }

          const current = {
            ...phase,
            request: revised.request,
            ...responseTools(run, revised.history),
          }

          control.phase = current

          return current
        }),
      ),
    )
  })

  const advance = (
    phase: Streaming,
    settled: Settled,
    released: Effect.Success<ReturnType<typeof releaseForWait>>,
  ) =>
    gate.withPermit(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const { run } = phase
          const failure = responseFailure(settled)

          if (failure?._tag === 'ThreadStoreError') {
            return yield* failure
          }

          if (settled.waits.length || released) {
            const waiting = yield* settleWaits(
              store,
              phase,
              settled,
              released,
              cells.closeRun({ threadId, runId: run.id }, 'Interrupted'),
            ).pipe(Effect.catchTag('ProviderError', (error) => failRun(run, error)))

            if (waiting === 'Leave') {
              return yield* leave(run)
            }

            if (waiting === 'Park') {
              control.phase = idle

              return idle
            }
          }

          if (Deferred.isDoneUnsafe(run.cancel)) {
            yield* cells.closeRun({ threadId, runId: run.id }, 'Cancelled')

            control.phase = idle

            return idle
          }

          if (failure) {
            yield* store.settle(threadId)

            if (!(yield* run.authorize)) {
              return yield* failure
            }

            return yield* recoverOrFail(phase, failure, settled.produced)
          }

          return yield* continueRun(phase, settled)
        }),
      ),
    )

  return Effect.gen(function* () {
    let phase = yield* start

    while (phase._tag === 'Streaming') {
      const streaming = yield* launch(phase)

      if (streaming._tag === 'Idle') {
        break
      }

      if (streaming.run !== phase.run) {
        phase = streaming

        continue
      }

      const settled = yield* streamResponse(
        streaming,
        Effect.sync(() => {
          control.phase = { _tag: 'Settling', run: streaming.run, stop: streaming.stop }
        }),
      )

      const released =
        settled.waits.length || streaming.pendingWorkers.size
          ? yield* releaseForWait(store, runtime.releaseSession, streaming, settled)
          : undefined

      phase = yield* advance(streaming, settled, released)
    }

    yield* store.settle(threadId)
  }).pipe(
    Effect.tapError((error) =>
      Effect.uninterruptible(
        gate.withPermit(recordOpenRunPause(store, threadId, error, control, pausedRuns, cells)),
      ),
    ),
    Effect.ensuring(
      gate.withPermit(
        Effect.gen(function* () {
          yield* closeInterruptedRun(threadId, control, pausedRuns, cells)

          yield* runtime.discardExchange(threadId)

          control.phase = idle

          yield* Deferred.succeed(done, undefined)
        }),
      ),
    ),
  )
}
