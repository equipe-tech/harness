import { RunId, ToolCallId } from '@harness/contracts/ids'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { AttachmentId } from '@harness/contracts/input-attachment'
import type { Delivery, ThreadEvent } from '@harness/contracts/thread-event'
import { Context, Deferred, Effect, Layer, Option, PubSub, RcMap, Stream } from 'effect'

import { askTool } from './ask-tool.ts'
import { AttachmentStore } from './attachment-store.ts'
import type { AttachmentError } from './attachment-store.ts'
import { CodeModeCells } from './code-mode-cells.ts'
import { codeModeTools, modelToolDefinitions } from './code-mode-tools.ts'
import type { FileOperations } from './history-summary.ts'
import type { ProviderError } from './model-provider.ts'
import { ModelProvider, ModelSettings } from './model-provider.ts'
import { QuotaLedger } from './quota-ledger.ts'
import { retriesAfter, scheduleRetry } from './response-retry.ts'
import { recordRunCancellation, recoverRun } from './run-cancellation.ts'
import { recordedRunFailure, recordOpenRunPause } from './run-failure.ts'
import { makeModelRequest } from './run-request.ts'
import { makeResponseRunner, responseFailure } from './run-response.ts'
import type { Run, Streaming, TextDelta } from './run-response.ts'
import { idle, makeControl, makeRun } from './thread-control.ts'
import type { ThreadControl } from './thread-control.ts'
import { commitThreadInput } from './thread-input.ts'
import type { InputIdConflict } from './thread-input.ts'
import { activeRun, nextStep, pendingInput, restartedCells } from './thread-projections.ts'
import type { PendingInput } from './thread-projections.ts'
import { projectPendingQuestion } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'
import type { ThreadStoreError } from './thread-store.ts'
import { ToolOutputSpill } from './tool-output.ts'
import { makeToolPipeline } from './tool-pipeline.ts'
import { ToolFailure, ToolRegistry, ToolWorkingDirectory } from './tool-registry.ts'

export type AgentLoopError = ProviderError | ThreadStoreError

type RequestStart = {
  readonly overflow?: ProviderError
  readonly compactedForOverflow: boolean
  readonly retries: number
  readonly startAt: number
}

const firstRequest: RequestStart = { compactedForOverflow: false, retries: 0, startAt: 0 }

const interruptInput = (history: ReadonlyArray<ThreadEvent>) =>
  pendingInput(history).filter(({ delivery }) => delivery === 'Interrupt')

export class AgentLoop extends Context.Service<
  AgentLoop,
  {
    readonly submit: (
      threadId: ThreadId,
      text: string,
      delivery: Delivery,
      inputId?: InputId,
      attachmentIds?: ReadonlyArray<AttachmentId>,
    ) => Effect.Effect<InputId, ThreadStoreError | InputIdConflict | AttachmentError>
    readonly cancel: (threadId: ThreadId, runId?: RunId) => Effect.Effect<void, ThreadStoreError>
    readonly run: (threadId: ThreadId) => Effect.Effect<void, AgentLoopError>
    readonly deltas: Stream.Stream<TextDelta>
  }
>()('@harness/agent-loop/AgentLoop') {
  static readonly layer = Layer.effect(
    AgentLoop,
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const attachments = Option.getOrUndefined(yield* Effect.serviceOption(AttachmentStore))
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
      const toolMode = settings.toolMode === 'direct' ? 'direct' : 'code'
      const tools = modelToolDefinitions(registry.definitions)[toolMode]

      const workTools = ToolRegistry.of({
        definitions: registry.definitions.filter(({ name }) => name !== askTool.name),
        get: (name) => (name === askTool.name ? Option.none() : registry.get(name)),
      })

      const nested = makeToolPipeline(store, workTools, directories)

      const fileOperations: FileOperations = ({ name, arguments: input, nested: inCell }) =>
        Option.match(workTools.get(name), {
          onNone: () => [],
          onSome: (tool) => tool.fileOperations(input, inCell),
        })

      const prepareRequest = makeModelRequest(
        store,
        settings,
        model,
        fileOperations,
        attachments?.read,
      )

      const imageInput = Option.exists(model, (capability) => capability.imageInput)

      const { streamResponse, settleQuestion } = makeResponseRunner(
        store,
        provider,
        output.project,
        deltas,
        quota.observe,
      )

      const recover = (threadId: ThreadId, events: ReadonlyArray<ThreadEvent>) =>
        recoverRun(store, threadId, events)

      const runThread = (threadId: ThreadId, control: ThreadControl) => {
        const { gate } = control
        const done = Deferred.makeUnsafe<void>()

        const failRun = (run: Run, error: ProviderError) =>
          Effect.gen(function* () {
            if (error.reason === 'AccountChanged') {
              yield* store.append(threadId, { _tag: 'ProviderAccountChanged', runId: run.id })
            }

            if (error.reason === 'BillingRestricted' || error.reason === 'AccountChanged') {
              yield* store.append(threadId, {
                _tag: 'RunEnded',
                runId: run.id,
                failure: recordedRunFailure(error),
              })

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
          { overflow, compactedForOverflow, retries, startAt }: RequestStart = firstRequest,
        ) =>
          Effect.gen(function* () {
            const stop = Deferred.makeUnsafe<void>()
            const owner = { threadId, runId: run.id }

            const restarted = restartedCells(history, run.id)

            const modelTools =
              toolMode === 'direct'
                ? workTools
                : ToolRegistry.make(
                    codeModeTools(
                      cells,
                      owner,
                      restarted,
                      workTools.definitions,
                      (cellId, call, project) =>
                        nested(
                          threadId,
                          run,
                          {
                            toolCallId: ToolCallId.make(crypto.randomUUID()),
                            name: call.name,
                            arguments: call.arguments,
                            nested: { cellId, line: call.line },
                          },
                          project,
                        ).pipe(
                          Effect.mapError(
                            () =>
                              new ToolFailure({
                                message: 'Could not record the nested tool call.',
                              }),
                          ),
                        ),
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
              stop,
              compactedForOverflow,
              retries,
              startAt,
              executeCall: makeToolPipeline(store, modelTools, directories),
            }

            control.phase = phase

            return phase
          })

        const start = gate.withPermit(
          Effect.uninterruptible(
            Effect.gen(function* () {
              const events = yield* store.read(threadId)
              const id = activeRun(events)
              const paused = pausedRuns.get(threadId)
              const resumed = paused?.id === Option.getOrUndefined(id) ? paused : undefined
              const recovered = resumed ? [] : yield* recover(threadId, events)

              const history = [...events, ...recovered]
              const pending = pendingInput(history)
              const [first] = pending

              if (projectPendingQuestion(history) || (Option.isNone(id) && first === undefined)) {
                return idle
              }

              const run = resumed
                ? { ...resumed, done }
                : yield* makeRun(
                    Option.getOrElse(id, () => RunId.make(crypto.randomUUID())),
                    history,
                    done,
                  )

              const input = pending.filter(
                (entry) => entry.delivery === 'Interrupt' || (Option.isNone(id) && entry === first),
              )

              const phase = yield* openResponse(run, history, input)

              pausedRuns.delete(threadId)

              return phase
            }),
          ),
        )

        const retryOrFail = (phase: Streaming, failure: ProviderError) =>
          Effect.gen(function* () {
            const history = yield* store.read(threadId)
            const input = interruptInput(history)
            const retry = yield* scheduleRetry(store, phase, failure, input.length > 0)

            if (Option.isNone(retry)) {
              return yield* failRun(phase.run, failure)
            }

            const { scheduled, start } = retry.value

            return yield* openResponse(phase.run, [...history, scheduled], input, {
              ...start,
              compactedForOverflow: phase.compactedForOverflow,
            })
          })

        const recoverOrFail = (phase: Streaming, failure: ProviderError, produced: boolean) =>
          failure.reason === 'ContextOverflow' && !phase.compactedForOverflow && !produced
            ? Effect.flatMap(store.read(threadId), (history) =>
                openResponse(phase.run, history, interruptInput(history), {
                  ...firstRequest,
                  overflow: failure,
                  compactedForOverflow: true,
                  retries: phase.retries,
                }),
              )
            : retryOrFail(phase, failure)

        const advance = (
          phase: Streaming,
          settled: Effect.Success<ReturnType<typeof streamResponse>>,
        ) =>
          gate.withPermit(
            Effect.uninterruptible(
              Effect.gen(function* () {
                const { run } = phase
                const { ended, produced, toolsRan } = settled
                const failure = responseFailure(settled)

                if (failure?._tag === 'ThreadStoreError') {
                  return yield* failure
                }

                const parked = yield* settleQuestion(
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

                const history = yield* store.read(threadId)

                const step = nextStep({
                  toolsRan,
                  unfinished: Option.exists(ended, (end) => end.unfinished),
                  pending: pendingInput(history),
                })

                if (step._tag === 'Continue') {
                  return yield* openResponse(run, history, step.input, {
                    ...firstRequest,
                    retries: retriesAfter(ended, phase.retries),
                  })
                }

                yield* cells.closeRun({ threadId, runId: run.id }, 'RunEnded')

                yield* store.append(threadId, { _tag: 'RunEnded', runId: run.id })

                control.phase = idle

                if (step._tag === 'FollowUp') {
                  const nextRun = yield* makeRun(RunId.make(crypto.randomUUID()), [], done)

                  return yield* openResponse(nextRun, yield* store.read(threadId), [step.input])
                }

                return idle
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

      return AgentLoop.of({
        submit: (threadId, text, delivery, requestedId, attachmentIds = []) =>
          Effect.scoped(
            Effect.gen(function* () {
              const control = yield* RcMap.get(threads, threadId)

              return yield* control.gate.withPermit(
                Effect.uninterruptible(
                  Effect.gen(function* () {
                    const { inputId, interrupt } = yield* commitThreadInput(
                      store,
                      threadId,
                      text,
                      delivery,
                      requestedId,
                      attachmentIds,
                      imageInput,
                      attachments,
                    )

                    if (interrupt && 'stop' in control.phase) {
                      yield* Deferred.succeed(control.phase.stop, undefined)
                    }

                    return inputId
                  }),
                ),
              )
            }),
          ),
        cancel: (threadId, requested) =>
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
                      yield* store.append(threadId, { _tag: 'RunCancelled', runId: phase.run.id })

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
          ),
        run: (threadId) =>
          Effect.scoped(
            Effect.gen(function* () {
              const control = yield* RcMap.get(threads, threadId)

              yield* control.runner.withPermit(runThread(threadId, control))
            }),
          ),
        deltas: Stream.fromPubSub(deltas),
      })
    }),
  ).pipe(Layer.provide(CodeModeCells.layer))
}
