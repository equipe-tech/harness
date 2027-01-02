import { RunId } from '@harness/contracts/ids'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ResponseDecision, ThreadEvent } from '@harness/contracts/thread-event'
import { Context, Deferred, Effect, Layer, Option, RcMap } from 'effect'

import { AttachmentStore } from './attachment-store.ts'
import { CodeModeCells } from './code-mode-cells.ts'
import type { LoopCatalog } from './code-mode-tools.ts'
import { instructionLoader } from './directory-instructions.ts'
import { ModelProvider, ModelSettings, ProviderError } from './model-provider.ts'
import { ParentThreads } from './parent-threads.ts'
import { QuotaLedger } from './quota-ledger.ts'
import { makeRequestInheritance } from './request-inheritance.ts'
import { replayableMemory } from './request-memory.ts'
import { firstRequest, recoverResponse, requestAfter } from './response-recovery.ts'
import type { RequestStart } from './response-recovery.ts'
import { responseTools } from './response-tools.ts'
import { makeAccountChoice } from './run-account.ts'
import { cancelAtGate, claimInput, withdrawInput } from './run-cancellation.ts'
import type { AgentCancellation, AgentCancellationResult, RunTarget } from './run-cancellation.ts'
import { recordRunEnd } from './run-end.ts'
import { endOnFailure, recordOpenRunPause } from './run-failure.ts'
import { recoveredRun } from './run-recovery.ts'
import { makeModelRequest } from './run-request.ts'
import { hasSiblings, makeResponseRunner, responseFailure } from './run-response.ts'
import type { Run, Streaming } from './run-response.ts'
import { makeRunStart } from './run-start.ts'
import type { BoardDispatch } from './run-start.ts'
import {
  closeInterruptedRun,
  idle,
  interruptResponse,
  makeControl,
  makeRun,
  signalNotice,
  takesInput,
} from './thread-control.ts'
import type { ThreadControl } from './thread-control.ts'
import { commitThreadInput, continuationInput, makeSubmit } from './thread-input.ts'
import type { CoordinationGuard, InputRejection } from './thread-input.ts'
import { commitNotice } from './thread-notices.ts'
import type { NoticeReceipt, ThreadNotice } from './thread-notices.ts'
import { initialRunInput, pendingInput } from './thread-projections.ts'
import type { PendingInput, RunAdmission } from './thread-projections.ts'
import { projectPendingQuestion, projectPendingCalls, waitsForRun } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'
import type { ThreadStoreError } from './thread-store.ts'
import { ToolOutputSpill } from './tool-output.ts'
import { workerDelegation } from './worker-delegation.ts'

type AgentLoopError = ProviderError | ThreadStoreError

type LoopInput = Parameters<typeof commitThreadInput>[2]

export { CellWorkerPool } from './cell-worker-pool.ts'

export { CommandSessionRecovery } from './run-recovery.ts'

export class AgentLoop extends Context.Service<
  AgentLoop,
  {
    readonly submit: ReturnType<typeof makeSubmit>
    readonly signalRead: (threadId: ThreadId) => Effect.Effect<void>
    readonly steer: (
      threadId: ThreadId,
      submission: LoopInput,
    ) => Effect.Effect<Option.Option<InputId>, ThreadStoreError | InputRejection>
    readonly requestContinuation: (
      threadId: ThreadId,
      inputId: InputId,
      model?: string,
    ) => Effect.Effect<InputId, ThreadStoreError | InputRejection>
    readonly cancel: (
      threadId: ThreadId,
      target?: RunTarget,
    ) => Effect.Effect<void, ThreadStoreError>
    readonly cancelAgent: (
      threadId: ThreadId,
      target: AgentCancellation,
    ) => Effect.Effect<AgentCancellationResult, ThreadStoreError>
    readonly cancelInput: (
      threadId: ThreadId,
      inputId: InputId,
    ) => Effect.Effect<void, ThreadStoreError>
    readonly withdrawInput: (
      threadId: ThreadId,
      inputId: InputId,
    ) => Effect.Effect<void, ThreadStoreError>
    readonly queueNotice: (
      threadId: ThreadId,
      notice: ThreadNotice,
      guard: CoordinationGuard,
    ) => Effect.Effect<NoticeReceipt | 'busy', ThreadStoreError>
    readonly run: (
      threadId: ThreadId,
      admission?: RunAdmission,
    ) => Effect.Effect<void, AgentLoopError>
  }
>()('@harness/agent-loop/AgentLoop') {
  static readonly make = (provided?: LoopCatalog) =>
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const attachments = Option.getOrUndefined(yield* Effect.serviceOption(AttachmentStore))
      const delegation = yield* workerDelegation
      const provider = yield* ModelProvider
      const quota = yield* QuotaLedger
      const output = yield* ToolOutputSpill
      const settings = yield* ModelSettings
      const memory = yield* replayableMemory(provider, settings.model)
      const cells = yield* CodeModeCells.make
      const threads = yield* RcMap.make({ lookup: (_threadId: ThreadId) => makeControl })
      const pausedRuns = new Map<ThreadId, Run>()
      const model = Option.fromUndefinedOr(provider.models.find(({ id }) => id === settings.model))
      const parents = Option.getOrUndefined(yield* Effect.serviceOption(ParentThreads))

      if (settings.inherited && !parents) {
        return yield* Effect.die('A thread that inherits history needs the ParentThreads service.')
      }

      const tools = yield* responseTools(
        store,
        settings,
        delegation && provider.models,
        provided,
        cells,
        output.render,
      )

      const { planning } = tools
      const readRunStart = yield* makeRunStart(store, tools.coordination, pausedRuns)

      const loadInstructions = yield* instructionLoader(
        store,
        tools.directories,
        tools.fileOperations,
      )

      const accounts = makeAccountChoice(provider, quota, model, settings.preferredAccount)

      const prepareRequest = makeModelRequest(
        store,
        settings,
        model,
        tools,
        attachments?.read,
        accounts,
        loadInstructions,
        memory,
        makeRequestInheritance(settings, model, parents),
      )

      const imageInput = Option.exists(model, (capability) => capability.imageInput)
      const inputServices = [imageInput, attachments, planning, tools.coordination] as const

      const { streamResponse, settleWaits, withReplies } = makeResponseRunner(
        store,
        provider,
        output.project,
        quota.observe,
        settings.sideChat ? undefined : delegation,
        tools.coordination,
      )

      const runThread = (threadId: ThreadId, control: ThreadControl, admission?: RunAdmission) => {
        const { gate } = control
        const awaitQueuedSignals = gate.withPermit(Effect.void)
        const done = Deferred.makeUnsafe<void>()
        let deferredOutputLimit: ProviderError | undefined

        const failRun = (run: Run, error: ProviderError) =>
          Effect.gen(function* () {
            if (yield* endOnFailure(store, threadId, run.id, error)) {
              control.phase = { _tag: 'Ended', run }
            } else if (yield* cells.hasRun({ threadId, runId: run.id })) {
              pausedRuns.set(threadId, run)
            }

            return yield* error
          })

        const openResponse = (
          run: Run,
          history: ReadonlyArray<ThreadEvent>,
          input: ReadonlyArray<PendingInput>,
          requestStart: RequestStart = firstRequest,
        ) =>
          Effect.gen(function* () {
            const { overflow: _overflow, ...attempt } = requestStart
            const stop = Deferred.makeUnsafe<void>()
            const notice = Deferred.makeUnsafe<void>()

            const { pipeline, ...prepared } = yield* prepareRequest(
              threadId,
              run.id,
              history,
              input,
              requestStart,
            ).pipe(Effect.catchTag('ProviderError', (error) => failRun(run, error)))

            const phase: Streaming = {
              _tag: 'Streaming',
              run,
              gate,
              ...prepared,
              pendingWorkers: new Set(
                projectPendingCalls(history, run.id).map(({ worker }) => worker),
              ),
              pendingCells: cells.hasRun({ threadId, runId: run.id }),
              waitingForThread: waitsForRun(history, run.id).length > 0,
              stop,
              notice,
              ...attempt,
              executeCall: pipeline(threadId, run, history, control),
            }

            control.phase = phase

            return phase
          })

        const startRun = Effect.fnUntraced(function* (history: ReadonlyArray<ThreadEvent>) {
          const input = initialRunInput(history, admission)

          if (input.length === 0) {
            return idle
          }

          const run = yield* makeRun(RunId.make(crypto.randomUUID()), [], done)

          return yield* openResponse(run, history, input)
        })

        const proceed = Effect.fnUntraced(function* (
          run: Run,
          history: ReadonlyArray<ThreadEvent>,
          decision: ResponseDecision,
          next: RequestStart,
          joined?: ReadonlyArray<PendingInput>,
        ) {
          const pending = pendingInput(history)
          const interrupts = joined ?? pending.filter(({ delivery }) => delivery === 'Interrupt')

          if (interrupts.length > 0 || decision === 'Continue') {
            return yield* openResponse(run, history, interrupts, next)
          }

          const failure =
            decision === 'OutputLimitReached'
              ? {
                  reason: decision,
                  message: 'The answer is incomplete because the model reached its output limit.',
                }
              : undefined

          yield* cells.closeRun({ threadId, runId: run.id }, 'RunEnded')

          yield* recordRunEnd(store, threadId, run.id, history, failure)

          control.phase = idle

          if (failure) {
            deferredOutputLimit = new ProviderError(failure)
          }

          if (pending.length > 0) {
            const next = yield* startRun(yield* store.readForRun(threadId))

            if (next._tag === 'Streaming') {
              return next
            }
          }

          return deferredOutputLimit ? yield* deferredOutputLimit : idle
        })

        const start = gate.withPermit(
          Effect.uninterruptible(
            Effect.gen(function* () {
              const admitted = yield* readRunStart(threadId, admission)

              if (!admitted) {
                return idle
              }

              const { events, runId, failure, resumed, dispatchWake, joined } = admitted
              const replied = yield* withReplies(threadId, events)

              if (runId === undefined) {
                return yield* startRun(replied)
              }

              const { history, decision } = yield* recoveredRun(
                store,
                threadId,
                runId,
                replied,
                failure !== undefined,
              )

              if (!decision) {
                return idle
              }

              const run = resumed ? { ...resumed, done } : yield* makeRun(runId, history, done)

              const request = { ...firstRequest, dispatchWake }
              const phase = yield* proceed(run, history, decision, request, joined)

              pausedRuns.delete(threadId)

              return phase
            }),
          ),
        )

        const release = Effect.fnUntraced(function* (run: Run, dispatch?: BoardDispatch['retire']) {
          const next = dispatch && (yield* dispatch)

          return next ? yield* openResponse(run, next.events, next.joined ?? []) : idle
        })

        const recoverOrFail = recoverResponse(store, threadId, openResponse, failRun, accounts)

        const advance = (
          phase: Streaming,
          settled: Effect.Success<ReturnType<typeof streamResponse>>,
        ) =>
          gate.withPermit(
            Effect.uninterruptible(
              Effect.gen(function* () {
                const { run } = phase
                const { produced } = settled
                const failure = responseFailure(settled)

                if (failure?._tag === 'ThreadStoreError') {
                  return yield* failure
                }

                const action = yield* settleWaits(
                  phase,
                  settled,
                  cells.closeRun({ threadId, runId: run.id }, 'Interrupted'),
                ).pipe(Effect.catchTag('ProviderError', (error) => failRun(run, error)))

                if (settled.pendingDispatch || action === 'Park') {
                  control.phase = idle

                  return yield* release(run, settled.pendingDispatch)
                }

                if (Deferred.isDoneUnsafe(run.cancel)) {
                  yield* cells.closeRun({ threadId, runId: run.id }, 'Cancelled')

                  control.phase = idle

                  return idle
                }

                if (failure) {
                  return yield* recoverOrFail(
                    { ...phase, request: settled.request },
                    failure,
                    produced,
                  )
                }

                const saved = yield* store.readForRun(threadId)
                const history = hasSiblings(phase) ? yield* withReplies(threadId, saved) : saved

                return yield* proceed(run, history, action, requestAfter(phase, settled))
              }),
            ),
          )

        return Effect.gen(function* () {
          let phase = yield* start

          while (phase._tag === 'Streaming') {
            const streaming = phase

            yield* awaitQueuedSignals

            const settled = yield* streamResponse(
              streaming,
              Effect.sync(() => {
                const { run, stop, notice } = streaming

                control.phase = { _tag: 'Settling', run, stop, notice }
              }),
            )

            phase = yield* advance(streaming, settled)
          }
        }).pipe(
          Effect.tapError((error) =>
            Effect.uninterruptible(gate.withPermit(recordOpenRunPause(store, threadId, error))),
          ),
          Effect.ensuring(
            gate.withPermit(
              Effect.gen(function* () {
                yield* closeInterruptedRun(threadId, control, pausedRuns, cells)

                yield* (
                  provider.discardToolExchange?.({ threadId, model: settings.model }) ?? Effect.void
                )

                control.phase = idle

                yield* Deferred.succeed(done, undefined)
              }),
            ),
          ),
        )
      }

      const guarded = <A, E>(
        threadId: ThreadId,
        use: (control: ThreadControl) => Effect.Effect<A, E>,
      ) =>
        Effect.scoped(
          Effect.flatMap(RcMap.get(threads, threadId), (control) =>
            control.gate.withPermit(Effect.uninterruptible(Effect.suspend(() => use(control)))),
          ),
        )

      const stop = (threadId: ThreadId, target?: RunTarget | AgentCancellation) =>
        guarded(threadId, (control) =>
          cancelAtGate(store, threadId, target, { control, pausedRuns, cells }),
        ).pipe(
          Effect.flatMap(({ result, done }) =>
            done ? Effect.as(Deferred.await(done), result) : Effect.succeed(result),
          ),
        )

      const cancel = (threadId: ThreadId, target?: RunTarget) =>
        Effect.asVoid(stop(threadId, target))

      const commitAt = (control: ThreadControl, threadId: ThreadId, submission: LoopInput) =>
        commitThreadInput(store, threadId, submission, ...inputServices).pipe(
          Effect.tap(({ interrupt }) => (interrupt ? interruptResponse(control) : Effect.void)),
          Effect.map(({ inputId }) => inputId),
        )

      const commit = (threadId: ThreadId, submission: LoopInput) =>
        guarded(threadId, (control) => commitAt(control, threadId, submission))

      return AgentLoop.of({
        submit: makeSubmit(commit),
        signalRead: (threadId) => Effect.asVoid(guarded(threadId, signalNotice)),
        steer: (threadId, submission) =>
          guarded(threadId, (control) =>
            Effect.gen(function* () {
              if (
                !takesInput(control) ||
                projectPendingQuestion(yield* store.read(threadId)) !== undefined
              ) {
                return Option.none<InputId>()
              }

              return Option.some(yield* commitAt(control, threadId, submission))
            }),
          ),
        requestContinuation: (threadId, inputId, model) =>
          commit(threadId, continuationInput(inputId, model)),
        cancel,
        cancelAgent: stop,
        cancelInput: (threadId, inputId) =>
          guarded(threadId, () => claimInput(store, threadId, inputId)).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.void,
                onSome: (runId) => cancel(threadId, runId),
              }),
            ),
          ),
        withdrawInput: (threadId, inputId) =>
          guarded(threadId, () => withdrawInput(store, threadId, inputId)),
        queueNotice: (threadId, notice, guard) =>
          Effect.scoped(
            Effect.flatMap(RcMap.get(threads, threadId), (control) =>
              commitNotice(store, threadId, notice, guard).pipe(
                Effect.tap((receipt) =>
                  receipt === 'queued' ? signalNotice(control) : Effect.void,
                ),
                Effect.uninterruptible,
                control.gate.withPermitsIfAvailable(1),
              ),
            ),
          ).pipe(Effect.map(Option.getOrElse(() => 'busy' as const))),
        run: (threadId, admission) =>
          Effect.scoped(
            Effect.flatMap(RcMap.get(threads, threadId), (control) =>
              control.runner.withPermit(runThread(threadId, control, admission)),
            ),
          ),
      })
    })

  static readonly layer = Layer.effect(AgentLoop, AgentLoop.make())
}
