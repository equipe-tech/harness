import { InputId, ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { Delivery, ThreadEvent } from '@harness/contracts/thread-event'
import {
  Context,
  Deferred,
  Effect,
  Layer,
  Option,
  PubSub,
  RcMap,
  Result,
  Semaphore,
  Stream,
  TxReentrantLock,
} from 'effect'

import { CodeModeCells } from './code-mode-cells.ts'
import { codeModeTools } from './code-mode-tools.ts'
import { planCompaction } from './history-compaction.ts'
import { ModelProvider, ModelSettings, ProviderError } from './model-provider.ts'
import { makeResponseRunner } from './run-response.ts'
import type { Run, Streaming, TextDelta } from './run-response.ts'
import {
  activeRun,
  modelHistory,
  nextStep,
  pendingInput,
  recoverCells,
  recoveryEvents,
  runAccount,
} from './thread-projections.ts'
import type { PendingInput } from './thread-projections.ts'
import { ThreadStore } from './thread-store.ts'
import type { ThreadStoreError } from './thread-store.ts'
import { ToolOutputSpill } from './tool-output.ts'
import { makeToolPipeline } from './tool-pipeline.ts'
import { ToolFailure, ToolRegistry, ToolWorkingDirectory } from './tool-registry.ts'

export type AgentLoopError = ProviderError | ThreadStoreError

type Idle = { readonly _tag: 'Idle' }

type Settling = {
  readonly _tag: 'Settling'
  readonly run: Run
  readonly stop: Streaming['stop']
}

type RunPhase = Idle | Streaming | Settling

type ThreadControl = {
  readonly gate: Semaphore.Semaphore
  readonly runner: Semaphore.Semaphore
  phase: RunPhase
}

const idle: Idle = { _tag: 'Idle' }

const makeControl = Effect.sync((): ThreadControl => ({
  gate: Semaphore.makeUnsafe(1),
  runner: Semaphore.makeUnsafe(1),
  phase: idle,
}))

const makeRun = (id: RunId, history: ReadonlyArray<ThreadEvent>, done: Run['done']) =>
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

export class AgentLoop extends Context.Service<
  AgentLoop,
  {
    readonly submit: (
      threadId: ThreadId,
      text: string,
      delivery: Delivery,
    ) => Effect.Effect<InputId, ThreadStoreError>
    readonly cancel: (threadId: ThreadId) => Effect.Effect<void, ThreadStoreError>
    readonly run: (threadId: ThreadId) => Effect.Effect<void, AgentLoopError>
    readonly deltas: Stream.Stream<TextDelta>
  }
>()('@harness/agent-loop/AgentLoop') {
  static readonly layer = Layer.effect(
    AgentLoop,
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const provider = yield* ModelProvider
      const registry = yield* ToolRegistry
      const directories = yield* ToolWorkingDirectory
      const output = yield* ToolOutputSpill
      const settings = yield* ModelSettings
      const cells = yield* CodeModeCells
      const deltas = yield* Effect.acquireRelease(PubSub.sliding<TextDelta>(256), PubSub.shutdown)
      const threads = yield* RcMap.make({ lookup: (_threadId: ThreadId) => makeControl })
      const pausedRuns = new Map<ThreadId, Run>()
      const model = Option.fromUndefinedOr(provider.models.find(({ id }) => id === settings.model))

      const nested = makeToolPipeline(store, registry, directories)
      const runResponse = makeResponseRunner(store, provider, output.project, deltas)

      const recover = (threadId: ThreadId, events: ReadonlyArray<ThreadEvent>) =>
        Effect.forEach([...recoveryEvents(events), ...recoverCells(events)], (event) =>
          store.append(threadId, event),
        )

      const runThread = (threadId: ThreadId, control: ThreadControl) => {
        const { gate } = control
        const done = Deferred.makeUnsafe<void>()

        const failRun = (run: Run, error: ProviderError) =>
          Effect.gen(function* () {
            const runId = run.id

            if (error.reason === 'AccountChanged') {
              yield* store.append(threadId, { _tag: 'ProviderAccountChanged', runId })
            }

            if (error.reason === 'BillingRestricted' || error.reason === 'AccountChanged') {
              yield* store.append(threadId, { _tag: 'RunEnded', runId })
            } else if (yield* cells.hasRun({ threadId, runId })) {
              pausedRuns.set(threadId, run)
            }

            return yield* error
          })

        const openResponse = (
          run: Run,
          history: ReadonlyArray<ThreadEvent>,
          input: ReadonlyArray<PendingInput>,
          overflow?: ProviderError,
        ) =>
          Effect.gen(function* () {
            const stop = Deferred.makeUnsafe<void>()
            const owner = { threadId, runId: run.id }

            const restarted = new Set(
              history.flatMap((event) =>
                event._tag === 'CellEnded' &&
                event.runId === run.id &&
                event.status === 'InterruptedByRestart'
                  ? [event.cellId]
                  : [],
              ),
            )

            const modelTools =
              settings.toolMode === 'direct'
                ? registry
                : ToolRegistry.make(
                    codeModeTools(
                      cells,
                      owner,
                      restarted,
                      registry.definitions,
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

            const plan = (
              events: ReadonlyArray<ThreadEvent>,
              reason: Parameters<typeof planCompaction>[0]['reason'],
            ) =>
              Option.flatMap(model, (capability) =>
                planCompaction({
                  events,
                  runId: run.id,
                  model: capability,
                  systemPrompt: settings.systemPrompt,
                  tools: modelTools.definitions,
                  reason,
                }),
              )

            const next = (history.at(-1)?.sequence ?? 0) + 1

            const compaction = plan(
              [
                ...history,
                ...input.map(({ inputId }, index): ThreadEvent => ({
                  _tag: 'InputAccepted',
                  inputId,
                  runId: run.id,
                  sequence: next + index,
                })),
              ],
              overflow ? 'Overflow' : 'Trigger',
            )

            if (overflow && Option.isNone(compaction)) {
              return yield* failRun(run, overflow)
            }

            const accepted = yield* Effect.forEach(input, ({ inputId }) =>
              store.append(threadId, { _tag: 'InputAccepted', inputId, runId: run.id }),
            )

            const events = [...history, ...accepted]

            const context = Option.isSome(compaction)
              ? [...events, yield* store.append(threadId, compaction.value)]
              : events

            const phase: Streaming = {
              _tag: 'Streaming',
              run,
              request: {
                ...settings,
                threadId,
                runId: run.id,
                responseId: ResponseId.make(crypto.randomUUID()),
                account: runAccount(events, run.id),
                messages: modelHistory(context),
                tools: modelTools.definitions,
              },
              stop,
              compactedForOverflow: overflow !== undefined,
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

              if (Option.isNone(id) && first === undefined) {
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

        const compactOrFail = (phase: Streaming, failure: ProviderError, produced: boolean) =>
          failure.reason === 'ContextOverflow' && !phase.compactedForOverflow && !produced
            ? Effect.flatMap(store.read(threadId), (history) =>
                openResponse(
                  phase.run,
                  history,
                  pendingInput(history).filter(({ delivery }) => delivery === 'Interrupt'),
                  failure,
                ),
              )
            : failRun(phase.run, failure)

        const advance = (
          phase: Streaming,
          settled: Effect.Success<ReturnType<typeof runResponse>>,
        ) =>
          gate.withPermit(
            Effect.uninterruptible(
              Effect.gen(function* () {
                const { run } = phase
                const { response, ended, produced, toolsRan, interrupted } = settled
                const failure = Result.isFailure(response) ? response.failure : undefined

                if (failure?._tag === 'ThreadStoreError') {
                  return yield* failure
                }

                if (Deferred.isDoneUnsafe(run.cancel)) {
                  yield* cells.closeRun({ threadId, runId: run.id }, 'Cancelled')

                  control.phase = idle

                  return idle
                }

                if (failure) {
                  return yield* compactOrFail(phase, failure, produced)
                }

                if (Option.isNone(ended) && !interrupted) {
                  return yield* failRun(
                    run,
                    new ProviderError({
                      reason: 'MissingResponseEnd',
                      message: 'The provider stream ended without a response end.',
                    }),
                  )
                }

                const history = yield* store.read(threadId)

                const step = nextStep({
                  toolsRan,
                  unfinished: Option.exists(ended, (end) => end.unfinished),
                  pending: pendingInput(history),
                })

                if (step._tag === 'Continue') {
                  return yield* openResponse(run, history, step.input)
                }

                yield* cells.closeRun({ threadId, runId: run.id }, 'RunEnded')

                yield* store.append(threadId, { _tag: 'RunEnded', runId: run.id })

                if (step._tag === 'FollowUp') {
                  const nextRun = yield* makeRun(RunId.make(crypto.randomUUID()), [], done)

                  return yield* openResponse(nextRun, yield* store.read(threadId), [step.input])
                }

                control.phase = idle

                return idle
              }),
            ),
          )

        return Effect.gen(function* () {
          let phase = yield* start

          while (phase._tag === 'Streaming') {
            const streaming = phase

            const settled = yield* runResponse(
              streaming,
              Effect.sync(() => {
                control.phase = { _tag: 'Settling', run: streaming.run, stop: streaming.stop }
              }),
            )

            phase = yield* advance(streaming, settled)
          }
        }).pipe(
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

      return AgentLoop.of({
        submit: (threadId, text, delivery) =>
          Effect.scoped(
            Effect.gen(function* () {
              const control = yield* RcMap.get(threads, threadId)

              return yield* control.gate.withPermit(
                Effect.uninterruptible(
                  Effect.gen(function* () {
                    const inputId = InputId.make(crypto.randomUUID())

                    yield* store.append(threadId, { _tag: 'InputQueued', inputId, text, delivery })

                    if (delivery === 'Interrupt' && control.phase._tag !== 'Idle') {
                      yield* Deferred.succeed(control.phase.stop, undefined)
                    }

                    return inputId
                  }),
                ),
              )
            }),
          ),
        cancel: (threadId) =>
          Effect.scoped(
            Effect.gen(function* () {
              const control = yield* RcMap.get(threads, threadId)

              const target = yield* control.gate.withPermit(
                Effect.uninterruptible(
                  Effect.gen(function* () {
                    const phase = control.phase

                    if (phase._tag === 'Idle') {
                      const events = yield* store.read(threadId)
                      const runId = activeRun(events)

                      if (Option.isSome(runId)) {
                        const paused = pausedRuns.get(threadId)

                        if (paused?.id !== runId.value) {
                          yield* recover(threadId, events)
                        }

                        yield* store.append(threadId, { _tag: 'RunCancelled', runId: runId.value })

                        pausedRuns.delete(threadId)

                        if (paused?.id === runId.value) {
                          yield* Deferred.succeed(paused.cancel, undefined)
                        }

                        yield* cells.closeRun({ threadId, runId: runId.value }, 'Cancelled')
                      }

                      return Option.none()
                    }

                    if (!Deferred.isDoneUnsafe(phase.run.cancel)) {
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
