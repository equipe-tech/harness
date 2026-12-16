import { RunId } from '@harness/contracts/ids'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { AttachmentId } from '@harness/contracts/input-attachment'
import type { Mention } from '@harness/contracts/mention'
import type { Delivery, ResponseDecision, ThreadEvent } from '@harness/contracts/thread-event'
import { Context, Deferred, Effect, Layer, Option, PubSub, RcMap, Stream } from 'effect'

import { AttachmentStore } from './attachment-store.ts'
import { CodeModeCells } from './code-mode-cells.ts'
import { codeModeCatalog, codeModeTools } from './code-mode-tools.ts'
import { instructionLoader } from './directory-instructions.ts'
import { ModelProvider, ModelSettings, ProviderError } from './model-provider.ts'
import { QuotaLedger } from './quota-ledger.ts'
import { firstRequest, recoverResponse } from './response-recovery.ts'
import type { RequestStart } from './response-recovery.ts'
import { retriesAfter } from './response-retry.ts'
import { makeAccountChoice } from './run-account.ts'
import { claimInput, recordRunCancellation, recoverRun, withdrawInput } from './run-cancellation.ts'
import { endOnFailure, recordOpenRunPause } from './run-failure.ts'
import { makeModelRequest } from './run-request.ts'
import { makeResponseRunner, responseFailure } from './run-response.ts'
import type { Run, Streaming, TextDelta } from './run-response.ts'
import {
  collectWorkerReplies,
  recordRunEnd,
  taskContinuation,
  TaskDelegation,
} from './task-delegation.ts'
import {
  idle,
  interruptResponse,
  makeControl,
  makeRun,
  pendingInterrupt,
} from './thread-control.ts'
import type { ThreadControl } from './thread-control.ts'
import { commitThreadInput, continuationInput } from './thread-input.ts'
import type { InputRejection, QuestionAnswerInput } from './thread-input.ts'
import { activeRun, pendingInput, replayDecision, restartedCells } from './thread-projections.ts'
import type { PendingInput } from './thread-projections.ts'
import { projectPendingCalls, projectPendingQuestion, projectThreadRun } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'
import type { ThreadStoreError } from './thread-store.ts'
import { ToolOutputSpill } from './tool-output.ts'
import { makeToolPipeline } from './tool-pipeline.ts'
import { registryFileOperations, ToolRegistry, ToolWorkingDirectory } from './tool-registry.ts'

type AgentLoopError = ProviderError | ThreadStoreError

export class AgentLoop extends Context.Service<
  AgentLoop,
  {
    readonly submit: (
      threadId: ThreadId,
      text: string,
      delivery: Delivery,
      inputId?: InputId,
      attachmentIds?: ReadonlyArray<AttachmentId>,
      account?: string,
      answer?: QuestionAnswerInput,
      mentions?: ReadonlyArray<Mention>,
    ) => Effect.Effect<InputId, ThreadStoreError | InputRejection>
    readonly requestContinuation: (
      threadId: ThreadId,
      inputId: InputId,
      model?: string,
    ) => Effect.Effect<InputId, ThreadStoreError | InputRejection>
    readonly cancel: (threadId: ThreadId, runId?: RunId) => Effect.Effect<void, ThreadStoreError>
    readonly cancelInput: (
      threadId: ThreadId,
      inputId: InputId,
    ) => Effect.Effect<void, ThreadStoreError>
    readonly withdrawInput: (
      threadId: ThreadId,
      inputId: InputId,
    ) => Effect.Effect<void, ThreadStoreError>
    readonly run: (threadId: ThreadId) => Effect.Effect<void, AgentLoopError>
    readonly deltas: Stream.Stream<TextDelta>
  }
>()('@harness/agent-loop/AgentLoop') {
  private static readonly make = (provided?: ReturnType<typeof codeModeCatalog>) =>
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const attachments = Option.getOrUndefined(yield* Effect.serviceOption(AttachmentStore))
      const delegation = Option.getOrUndefined(yield* Effect.serviceOption(TaskDelegation))
      const provider = yield* ModelProvider
      const quota = yield* QuotaLedger
      const registry = yield* ToolRegistry
      const directories = yield* ToolWorkingDirectory
      const output = yield* ToolOutputSpill
      const settings = yield* ModelSettings
      const cells = yield* CodeModeCells
      const deltas = yield* Effect.acquireRelease(PubSub.sliding<TextDelta>(256), PubSub.shutdown)
      const threads = yield* RcMap.make({ lookup: (_threadId: ThreadId) => makeControl })
      const pausedRuns = new Map<ThreadId, Run>()
      const model = Option.fromUndefinedOr(provider.models.find(({ id }) => id === settings.model))

      const catalog =
        provided ?? codeModeCatalog(registry.definitions, delegation && provider.models)

      const tools = delegation ? catalog.coordinator : catalog.worker
      const workTools = catalog.workTools(registry)
      const nested = makeToolPipeline(store, workTools, directories)

      const fileOperations = registryFileOperations(workTools)
      const loadInstructions = yield* instructionLoader(store, directories, fileOperations)

      const accounts = makeAccountChoice(provider, quota, model, settings.preferredAccount)

      const prepareRequest = makeModelRequest(
        store,
        settings,
        model,
        fileOperations,
        attachments?.read,
        accounts,
        loadInstructions,
      )

      const imageInput = Option.exists(model, (capability) => capability.imageInput)

      const { streamResponse, settleWaits } = makeResponseRunner(
        store,
        provider,
        output.project,
        deltas,
        quota.observe,
        delegation?.taskLimit,
      )

      const recover = (threadId: ThreadId, events: ReadonlyArray<ThreadEvent>) =>
        recoverRun(store, threadId, events)

      const runThread = (threadId: ThreadId, control: ThreadControl) => {
        const { gate } = control
        const done = Deferred.makeUnsafe<void>()
        let deferredOutputLimit: ProviderError | undefined

        const withReplies = (history: ReadonlyArray<ThreadEvent>) =>
          collectWorkerReplies(store, threadId, history, output.project)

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
            const { overflow, ...attempt } = requestStart
            const stop = Deferred.makeUnsafe<void>()
            const owner = { threadId, runId: run.id }

            const restarted = restartedCells(history, run.id)

            const modelTools = ToolRegistry.make(
              codeModeTools(cells, owner, restarted, catalog, output.render, (call, project) =>
                nested(threadId, run, call, project, pendingInterrupt(control, run)),
              ),
            )

            const request = yield* prepareRequest(
              threadId,
              run.id,
              history,
              input,
              tools,
              overflow,
            ).pipe(Effect.catchTag('ProviderError', (error) => failRun(run, error)))

            const phase: Streaming = {
              _tag: 'Streaming',
              run,
              request,
              pendingWorkers: new Set(
                projectPendingCalls(history, run.id).map(({ worker }) => worker),
              ),
              stop,
              ...attempt,
              executeCall: makeToolPipeline(store, modelTools, directories),
            }

            control.phase = phase

            return phase
          })

        const startRun = Effect.fnUntraced(function* (history: ReadonlyArray<ThreadEvent>) {
          const pending = pendingInput(history)
          const [first] = pending

          if (!first) {
            return idle
          }

          const input = pending.filter((entry) => entry.delivery === 'Interrupt' || entry === first)
          const run = yield* makeRun(RunId.make(crypto.randomUUID()), [], done)

          return yield* openResponse(run, history, input)
        })

        const proceed = Effect.fnUntraced(function* (
          run: Run,
          history: ReadonlyArray<ThreadEvent>,
          decision: ResponseDecision,
          retries: number,
        ) {
          const pending = pendingInput(history)
          const interrupts = pending.filter(({ delivery }) => delivery === 'Interrupt')

          if (interrupts.length > 0 || decision === 'Continue') {
            return yield* openResponse(run, history, interrupts, { ...firstRequest, retries })
          }

          const failure =
            decision === 'OutputLimitReached'
              ? {
                  reason: decision,
                  message: 'The answer is incomplete because the model reached its output limit.',
                }
              : undefined

          yield* cells.closeRun({ threadId, runId: run.id }, 'RunEnded')

          yield* recordRunEnd(store, threadId, run.id, failure)

          control.phase = idle

          if (failure) {
            deferredOutputLimit = new ProviderError(failure)
          }

          if (pending.length > 0) {
            return yield* startRun(yield* store.read(threadId))
          }

          return deferredOutputLimit ? yield* deferredOutputLimit : idle
        })

        const start = gate.withPermit(
          Effect.uninterruptible(
            Effect.gen(function* () {
              const events = yield* store.read(threadId)
              const { runId, failure } = projectThreadRun(events)
              const paused = pausedRuns.get(threadId)
              const resumed = paused?.id === runId ? paused : undefined
              const recovered = resumed ? [] : yield* recover(threadId, events)

              const history = yield* withReplies([...events, ...recovered])

              if (runId === undefined) {
                return yield* startRun(history)
              }

              const tasks = taskContinuation(history)

              if (projectPendingQuestion(history, runId) || (tasks === 'Waiting' && !failure)) {
                return idle
              }

              const run = resumed ? { ...resumed, done } : yield* makeRun(runId, history, done)
              const decision = tasks === 'Idle' ? replayDecision(history, runId) : 'Continue'
              const phase = yield* proceed(run, history, decision, 0)

              pausedRuns.delete(threadId)

              return phase
            }),
          ),
        )

        const recoverOrFail = recoverResponse(store, threadId, openResponse, failRun, accounts)

        const advance = (
          phase: Streaming,
          settled: Effect.Success<ReturnType<typeof streamResponse>>,
        ) =>
          gate.withPermit(
            Effect.uninterruptible(
              Effect.gen(function* () {
                const { run } = phase
                const { ended, produced, decision } = settled
                const failure = responseFailure(settled)

                if (failure?._tag === 'ThreadStoreError') {
                  return yield* failure
                }

                const parked = yield* settleWaits(
                  phase,
                  settled,
                  cells.closeRun({ threadId, runId: run.id }, 'Interrupted'),
                ).pipe(Effect.catchTag('ProviderError', (error) => failRun(run, error)))

                if (parked) {
                  control.phase = idle

                  return idle
                }

                if (Deferred.isDoneUnsafe(run.cancel)) {
                  yield* cells.closeRun({ threadId, runId: run.id }, 'Cancelled')

                  control.phase = idle

                  return idle
                }

                if (failure) {
                  return yield* recoverOrFail(phase, failure, produced)
                }

                const saved = yield* store.read(threadId)
                const history = phase.pendingWorkers.size > 0 ? yield* withReplies(saved) : saved

                return yield* proceed(run, history, decision, retriesAfter(ended, phase.retries))
              }),
            ),
          )

        return Effect.gen(function* () {
          let phase = yield* start

          while (phase._tag === 'Streaming') {
            const streaming = phase

            const settled = yield* streamResponse(
              streaming,
              Effect.sync(() => {
                control.phase = { _tag: 'Settling', run: streaming.run, stop: streaming.stop }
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
                if (control.phase._tag !== 'Idle') {
                  const { run } = control.phase

                  if (pausedRuns.get(threadId) !== run || Deferred.isDoneUnsafe(run.cancel)) {
                    pausedRuns.delete(threadId)

                    yield* cells.closeRun(
                      { threadId, runId: run.id },
                      Deferred.isDoneUnsafe(run.cancel) ? 'Cancelled' : 'Interrupted',
                    )
                  }
                }

                control.phase = idle

                yield* Deferred.succeed(done, undefined)
              }),
            ),
          ),
        )
      }

      const cancelIdle = (threadId: ThreadId, requested: RunId | undefined) =>
        Effect.gen(function* () {
          const events = yield* store.read(threadId)
          const runId = Option.getOrUndefined(activeRun(events))

          if (runId === undefined || (requested !== undefined && runId !== requested)) {
            return
          }

          const paused = pausedRuns.get(threadId)

          if (paused?.id !== runId) {
            yield* recover(threadId, events)
          }

          yield* recordRunCancellation(store, threadId, runId, events)

          pausedRuns.delete(threadId)

          if (paused?.id === runId) {
            yield* Deferred.succeed(paused.cancel, undefined)
          }

          yield* cells.closeRun({ threadId, runId }, 'Cancelled')
        })

      const cancel = (threadId: ThreadId, requested?: RunId) =>
        Effect.scoped(
          Effect.gen(function* () {
            const control = yield* RcMap.get(threads, threadId)

            const target = yield* control.gate.withPermit(
              Effect.uninterruptible(
                Effect.gen(function* () {
                  const phase = control.phase

                  if (phase._tag === 'Idle') {
                    yield* cancelIdle(threadId, requested)

                    return Option.none()
                  }

                  if (requested !== undefined && phase.run.id !== requested) {
                    return Option.none()
                  }

                  if (phase._tag !== 'Ended' && !Deferred.isDoneUnsafe(phase.run.cancel)) {
                    const events = yield* store.read(threadId)

                    yield* recordRunCancellation(store, threadId, phase.run.id, events)

                    yield* Deferred.succeed(phase.run.cancel, undefined)

                    yield* Deferred.succeed(phase.stop, undefined)
                  }

                  return Option.some(phase.run.done)
                }),
              ),
            )

            if (Option.isSome(target)) {
              yield* Deferred.await(target.value)
            }
          }),
        )

      const guarded = <A, E>(
        threadId: ThreadId,
        use: (control: ThreadControl) => Effect.Effect<A, E>,
      ) =>
        Effect.scoped(
          Effect.flatMap(RcMap.get(threads, threadId), (control) =>
            control.gate.withPermit(Effect.uninterruptible(use(control))),
          ),
        )

      const commit = (threadId: ThreadId, submission: Parameters<typeof commitThreadInput>[2]) =>
        guarded(threadId, (control) =>
          commitThreadInput(store, threadId, submission, imageInput, attachments).pipe(
            Effect.tap(({ interrupt }) => (interrupt ? interruptResponse(control) : Effect.void)),
            Effect.map(({ inputId }) => inputId),
          ),
        )

      return AgentLoop.of({
        submit: (
          threadId,
          text,
          delivery,
          inputId,
          attachmentIds = [],
          account,
          answer,
          mentions = [],
        ) =>
          commit(threadId, { text, delivery, inputId, attachmentIds, mentions, account, answer }),
        requestContinuation: (threadId, inputId, model) =>
          commit(threadId, continuationInput(inputId, model)),
        cancel,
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
        run: (threadId) =>
          Effect.scoped(
            Effect.flatMap(RcMap.get(threads, threadId), (control) =>
              control.runner.withPermit(runThread(threadId, control)),
            ),
          ),
        deltas: Stream.fromPubSub(deltas),
      })
    })

  static readonly layerWithCatalog = (catalog?: ReturnType<typeof codeModeCatalog>) =>
    Layer.effect(AgentLoop, AgentLoop.make(catalog)).pipe(Layer.provide(CodeModeCells.layer))

  static readonly layer = AgentLoop.layerWithCatalog()
}
