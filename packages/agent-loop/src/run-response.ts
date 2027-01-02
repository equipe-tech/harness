import type { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type {
  ResponseDecision,
  ThreadEvent,
  ThreadEventData,
} from '@harness/contracts/thread-event'
import { Clock, Deferred, Duration, Effect, Fiber, Option, Result, Stream } from 'effect'
import type { Scope, Semaphore, TxReentrantLock } from 'effect'

import { askTool, decodeAsk } from './ask-tool.ts'
import { providerDispatch } from './board-provider.ts'
import { ProviderError } from './model-provider.ts'
import type { ModelProvider, ModelRequest, ProviderEvent } from './model-provider.ts'
import { traceModelResponse } from './model-response-span.ts'
import { promptCharacters } from './prompt-characters.ts'
import type { QuotaLedger } from './quota-ledger.ts'
import type { LimitRefusal } from './request-limit.ts'
import type { BoardDispatch } from './run-start.ts'
import { snapshotWaits } from './task-checkouts.ts'
import { orderedTeamStages, settleBoardCall, teamCallStages } from './team-calls.ts'
import type { ThreadCoordination } from './thread-coordination.ts'
import type { ResponseItem } from './thread-projections.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'
import { collectThreadWaits } from './thread-waits.ts'
import type { makeToolPipeline, ToolOutcomeProjection } from './tool-pipeline.ts'
import { workerCallStages } from './worker-calls.ts'
import type { CallStage, RunWait, StagedCall } from './worker-calls.ts'
import type { WorkerDelegation } from './worker-delegation.ts'
import { collectWorkerReplies } from './worker-replies.ts'

export type Run = {
  readonly id: RunId
  readonly lock: TxReentrantLock.TxReentrantLock
  readonly cancel: Deferred.Deferred<void>
  readonly done: Deferred.Deferred<void>
  readonly callIds: Set<ToolCallId>
}

export type Streaming = {
  readonly _tag: 'Streaming'
  readonly run: Run
  readonly gate: Semaphore.Semaphore
  readonly request: ModelRequest
  readonly dispatchWake?: BoardDispatch | undefined
  readonly retrySequence?: number | undefined
  readonly refresh: Effect.Effect<ModelRequest>
  readonly pendingWorkers: ReadonlySet<ThreadId>
  readonly pendingCells?: Effect.Effect<boolean>
  readonly waitingForThread: boolean
  readonly stop: Deferred.Deferred<void>
  readonly notice: Deferred.Deferred<void>
  readonly compactedForOverflow: boolean
  readonly withheldForRejection: boolean
  readonly retries: number
  readonly startAt: number
  readonly executeCall: ReturnType<typeof makeToolPipeline>
  readonly refusedProposals?: ReadonlyArray<string>
}

type ToolFiber = Fiber.Fiber<void, ThreadStoreError>

export const hasSiblings = ({ pendingWorkers, waitingForThread }: Streaming) =>
  pendingWorkers.size > 0 || waitingForThread

type ResponseEnded = Extract<ProviderEvent, { _tag: 'ResponseEnded' }>

const unsettledWait = {
  QuestionAsked: 'The response did not finish asking the question.',
  TaskDelegated: 'The response did not finish delegating the task.',
  WorkerMessaged: 'The response did not finish sending the message.',
} as const

const responseDecision = (toolsRan: boolean, end?: ResponseEnded): ResponseDecision => {
  if (toolsRan || end?.unfinished) {
    return 'Continue'
  }

  return end?.stopReason === 'Length' ? 'OutputLimitReached' : 'End'
}

const responseEndEvent = (request: ModelRequest, end: ResponseEnded, toolsRan: boolean) =>
  ({
    _tag: 'ResponseEnded',
    runId: request.runId,
    responseId: request.responseId,
    decision: responseDecision(toolsRan, end),
    model: request.model,
    usage: end.usage,
    ...(end.timing && { timing: end.timing }),
    promptCharacters: promptCharacters(request),
  }) satisfies ThreadEventData

export const responseFailure = ({
  response,
  ended,
  interrupted,
}: {
  readonly response: Result.Result<void, ProviderError | ThreadStoreError>
  readonly ended: Option.Option<ReturnType<typeof responseEndEvent>>
  readonly interrupted: boolean
}) => {
  if (Result.isFailure(response)) {
    return response.failure
  }

  if (Option.isNone(ended) && !interrupted) {
    return new ProviderError({
      reason: 'MissingResponseEnd',
      message: 'The provider stream ended without a response end.',
    })
  }

  return undefined
}

export const makeResponseRunner = (
  store: typeof ThreadStore.Service,
  provider: typeof ModelProvider.Service,
  project: ToolOutcomeProjection,
  observeQuota: typeof QuotaLedger.Service.observe,
  delegation?: WorkerDelegation,
  coordination?: ThreadCoordination['Service'],
  refuseAtLimit: LimitRefusal = () => Effect.undefined,
) => {
  const withReplies = Effect.fnUntraced(function* (
    threadId: ThreadId,
    history: ReadonlyArray<ThreadEvent>,
  ) {
    const replies = yield* collectWorkerReplies(
      store,
      threadId,
      history,
      project,
      delegation?.checkouts,
    )

    return yield* collectThreadWaits(store, threadId, replies, project, coordination)
  })

  const closeItem = (
    { run, request, stop, notice, executeCall }: Streaming,
    item: ResponseItem,
    scope: Scope.Scope,
    stageFor: (item: StagedCall) => CallStage | undefined,
  ) =>
    Effect.gen(function* () {
      const { threadId, runId, responseId } = request

      if (item._tag === 'ToolCall' && run.callIds.has(item.toolCallId)) {
        return yield* new ProviderError({
          reason: 'DuplicateToolCall',
          message: 'The provider repeated a committed tool call ID.',
        })
      }

      yield* store.append(threadId, { _tag: 'ItemCompleted', runId, responseId, item })

      if (item._tag !== 'ToolCall') {
        return Option.none<ToolFiber>()
      }

      const { toolCallId, name, arguments: args } = item

      run.callIds.add(toolCallId)

      const stage = stageFor(item)

      if (stage !== undefined) {
        yield* stage(item)

        return Option.none<ToolFiber>()
      }

      return Option.some(
        yield* Effect.forkIn(
          executeCall(
            threadId,
            run,
            { toolCallId, name, arguments: args },
            project,
            stop,
            notice,
          ).pipe(Effect.asVoid),
          scope,
          { startImmediately: true },
        ),
      )
    })

  const streamResponse = (phase: Streaming, settle: Effect.Effect<void>) =>
    Effect.scopedWith((toolScope) =>
      Effect.gen(function* () {
        const tools: Array<ToolFiber> = []
        const { refresh, stop, notice, startAt, pendingWorkers } = phase
        let { request } = phase
        let ended = Option.none<ReturnType<typeof responseEndEvent>>()
        const waits: Array<RunWait> = []
        const isolated = new Set<ToolCallId>()
        let account = Option.getOrUndefined(request.account)
        let toolsRan = false
        let produced = false

        const refuse = (toolCallId: ToolCallId, message: string) =>
          store
            .append(request.threadId, {
              _tag: 'ToolCallFinished',
              runId: request.runId,
              toolCallId,
              outcome: { _tag: 'Failed', message },
            })
            .pipe(Effect.asVoid)

        const question = ({ toolCallId, arguments: args }: StagedCall) => {
          const decoded = decodeAsk(args)

          if (Result.isFailure(decoded)) {
            return refuse(toolCallId, decoded.failure)
          }

          if (waits.some(({ _tag }) => _tag === 'QuestionAsked')) {
            return refuse(
              toolCallId,
              'Only one ask can be pending at a time. Put every question in one ask.',
            )
          }

          waits.push({
            _tag: 'QuestionAsked',
            runId: request.runId,
            toolCallId,
            questions: decoded.success,
          })

          return Effect.void
        }

        const stages = new Map<string, CallStage>([
          [askTool.name, question],
          ...(delegation && coordination
            ? teamCallStages({
                phase,
                store,
                coordination,
                project,
                waits,
                finishEarlier: () => Fiber.joinAll(tools),
                refuse,
              })
            : []),
          ...(delegation === undefined
            ? []
            : workerCallStages({
                store,
                project,
                delegation,
                request,
                waits,
                pendingWorkers,
                isolated,
                gate: phase.gate,
                cancel: phase.run.cancel,
                refuse,
              })),
        ])

        const { stageFor, pendingBoard } = orderedTeamStages(stages, refuse)
        const hasWaits = () => waits.length > 0 || pendingBoard() !== undefined
        let truncated = false

        const receive = (event: ProviderEvent) =>
          Effect.gen(function* () {
            if (Deferred.isDoneUnsafe(stop)) {
              return false
            }

            switch (event._tag) {
              case 'AccountBound': {
                if (Option.isNone(request.account)) {
                  yield* store.append(request.threadId, {
                    _tag: 'ProviderAccountBound',
                    runId: request.runId,
                    account: event.account,
                  })

                  account = event.account
                }

                return true
              }
              case 'QuotaObserved': {
                yield* observeQuota(event.observation).pipe(
                  Effect.catch(() => Effect.logWarning('Could not store provider quota.')),
                )

                return true
              }
              case 'TextDelta': {
                produced = true

                return true
              }
              case 'ItemClosed': {
                produced = true

                const tool = yield* closeItem(phase, event.item, toolScope, stageFor)

                toolsRan ||= event.item._tag === 'ToolCall'

                tools.push(...Option.toArray(tool))

                return true
              }
              case 'ResponseEnded': {
                const end = responseEndEvent(request, event, toolsRan)

                truncated = event.stopReason === 'Length'

                if (!hasWaits()) {
                  yield* store.append(request.threadId, end)
                }

                ended = Option.some(end)

                return false
              }
            }
          })

        const remaining = startAt - (yield* Clock.currentTimeMillis)

        if (remaining > 0) {
          yield* Effect.raceFirst(Effect.sleep(Duration.millis(remaining)), Deferred.await(stop))

          request = yield* refresh
        }

        const superseded = Deferred.isDoneUnsafe(notice)

        const dispatch = providerDispatch(
          phase,
          superseded,
          () => provider.stream(request),
          refuseAtLimit(request),
        )

        const response = yield* traceModelResponse(provider.models, request, (observe) =>
          Stream.unwrap(dispatch.enter).pipe(
            Stream.interruptWhen(Deferred.await(stop)),
            Stream.tap(observe),
            Stream.runForEachWhile(receive),
          ),
        ).pipe(Effect.result)

        const pendingDispatch = dispatch.pending()
        const interrupted = !!pendingDispatch || superseded || Deferred.isDoneUnsafe(stop)

        yield* settle

        yield* Fiber.joinAll(tools)

        return {
          request,
          response,
          ended,
          decision: Option.isSome(ended)
            ? ended.value.decision
            : responseDecision(toolsRan || superseded),
          produced,
          toolsRan,
          interrupted,
          pendingDispatch,
          superseded,
          isolated,
          boardCall: pendingBoard(),
          truncated,
          waits: waits.map((wait): RunWait =>
            'worker' in wait && account !== undefined ? { ...wait, account } : wait,
          ),
        }
      }),
    )

  const releaseSession = provider.releaseSession ?? (() => Effect.void)

  const waitingForSiblings = (
    phase: Streaming,
    { ended, response }: Effect.Success<ReturnType<typeof streamResponse>>,
  ) =>
    hasSiblings(phase) &&
    !Deferred.isDoneUnsafe(phase.stop) &&
    Result.isSuccess(response) &&
    Option.exists(ended, (event) => event.decision !== 'Continue')

  const commitWaits = Effect.fnUntraced(function* (
    { request }: Streaming,
    { waits, isolated }: Effect.Success<ReturnType<typeof streamResponse>>,
    end: ReturnType<typeof responseEndEvent>,
  ) {
    const { threadId } = request
    const events = yield* snapshotWaits(delegation?.checkouts, threadId, waits, isolated)

    yield* store.appendBatch(threadId, [end, ...events])

    if (events.some(({ _tag }) => _tag !== 'ToolCallFinished')) {
      return 'Park' as const
    }

    return end.decision
  })

  const settleWaits = Effect.fnUntraced(function* (
    phase: Streaming,
    settled: Effect.Success<ReturnType<typeof streamResponse>>,
    closeCells: Effect.Effect<void>,
  ) {
    const { request, stop } = phase
    const { waits, ended: end, response } = settled

    if (settled.boardCall) {
      return yield* settleBoardCall(
        phase,
        store,
        coordination,
        settled.boardCall,
        end,
        Result.isSuccess(response) && !settled.truncated,
        Effect.suspend(() => releaseSession(request)),
      )
    }

    if (waitingForSiblings(phase, settled)) {
      yield* releaseSession(request)

      yield* closeCells

      return 'Park' as const
    }

    if (waits.length === 0) {
      return settled.decision
    }

    const stopped = Deferred.isDoneUnsafe(stop)
    let failure: ProviderError | undefined

    if (Option.isSome(end) && Result.isSuccess(response) && !stopped) {
      const released = yield* Effect.result(releaseSession(request))

      if (Result.isSuccess(released)) {
        yield* closeCells

        return yield* commitWaits(phase, settled, end.value)
      }

      failure = released.failure
    }

    yield* store.appendBatch(request.threadId, [
      ...Option.toArray(end),
      ...waits.map(({ _tag, runId, toolCallId }): ThreadEventData => ({
        _tag: 'ToolCallFinished',
        runId,
        toolCallId,
        outcome: stopped
          ? { _tag: 'Cancelled' }
          : { _tag: 'Failed', message: failure?.message ?? unsettledWait[_tag] },
      })),
    ])

    if (failure) {
      return yield* failure
    }

    return settled.decision
  })

  return { streamResponse, settleWaits, withReplies }
}
