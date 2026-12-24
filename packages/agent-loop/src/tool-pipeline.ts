import type { ThreadId } from '@harness/contracts/ids'
import type { CellDelivery, ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome, TurnItem } from '@harness/contracts/turn-item'
import { Cause, Deferred, Effect, Exit, Option, TxReentrantLock } from 'effect'
import type { Schema, Scope } from 'effect'

import type { ModelRequest } from './model-provider.ts'
import { captureOutput } from './retained-output.ts'
import { stageBatch, stageCall, stageEvent } from './staged-commands.ts'
import type { Confirmation } from './staged-commands.ts'
import type { Run } from './thread-control.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'
import { RetainToolOutput } from './tool-output.ts'
import { ToolStopped } from './tool-registry.ts'
import type {
  ToolCallIdentity,
  ToolLockMode,
  ToolRegistry,
  ToolStop,
  ToolStopReason,
  ToolWorkingDirectory,
} from './tool-registry.ts'

export type ToolInvocation = {
  readonly toolCallId: ToolCallIdentity['toolCallId']
  readonly name: string
  readonly arguments: Schema.Json
  readonly nested?: ToolCallIdentity['nested']
}

export type ToolOutcomeProjection = (
  outcome: ToolOutcome,
  identity: ToolCallIdentity,
) => Effect.Effect<ToolOutcome>

type ToolRun = Pick<Run, 'id' | 'lock' | 'cancel' | 'authorize'>

type PendingItem = {
  readonly start: Effect.Effect<void, ThreadStoreError>
  readonly committed: Effect.Effect<boolean, ThreadStoreError>
}

const refuseDiscarded = (start: Confirmation | undefined) =>
  start && Deferred.isDoneUnsafe(start) ? Deferred.await(start) : Effect.void

const withToolLock = <A, E>(
  mode: ToolLockMode,
  lock: TxReentrantLock.TxReentrantLock,
  work: Effect.Effect<A, E>,
) => {
  switch (mode) {
    case 'shared':
      return TxReentrantLock.withReadLock(lock, work)
    case 'exclusive':
      return TxReentrantLock.withWriteLock(lock, work)
    case 'none':
      return work
  }
}

export const makeToolPipeline = (
  store: typeof ThreadStore.Service,
  registry: typeof ToolRegistry.Service,
  directories: typeof ToolWorkingDirectory.Service,
  unavailable?: (name: string) => string | undefined,
) => {
  const runTool = Effect.fnUntraced(function* (
    identity: ToolCallIdentity,
    run: ToolRun,
    call: ToolInvocation,
    stop: Deferred.Deferred<void>,
    onDiscard: (discard: Effect.Effect<void>) => void,
    deliverCell: (delivery: CellDelivery) => void,
    started: Effect.Effect<unknown, ThreadStoreError>,
  ) {
    const { threadId } = identity
    const cancelled: ToolOutcome = { _tag: 'Cancelled' }

    const cancel = Deferred.await(run.cancel).pipe(Effect.as<ToolStopReason>('Cancel'))

    if (Deferred.isDoneUnsafe(run.cancel)) {
      return cancelled
    }

    const tool = registry.get(call.name)

    if (Option.isNone(tool)) {
      return {
        _tag: 'Failed',
        message: unavailable?.(call.name) ?? `Unknown tool: ${call.name}`,
      } satisfies ToolOutcome
    }

    const stopReason = () =>
      Deferred.isDoneUnsafe(run.cancel)
        ? 'Cancel'
        : Deferred.isDoneUnsafe(stop)
          ? 'Interrupt'
          : undefined

    const requested = tool.value.yieldOnStop
      ? Effect.raceFirst(
          cancel,
          Deferred.await(stop).pipe(Effect.map(() => stopReason() ?? 'Interrupt')),
        )
      : cancel

    let committed = false
    let denied: ThreadStoreError | undefined
    const { effectFree } = tool.value

    const authorize = effectFree
      ? Effect.succeed(true)
      : Effect.catch(run.authorize, (failure) => {
          denied = failure

          return Effect.succeed(false)
        })

    const control: ToolStop | undefined = tool.value.yieldOnStop
      ? {
          requested,
          deliverCell,
          commit: <A, E>(
            start: () => Effect.Effect<A, E>,
            discard?: (value: A) => Effect.Effect<void>,
          ) =>
            Effect.uninterruptible(
              Effect.gen(function* () {
                if (!effectFree && !(yield* authorize)) {
                  return yield* new ToolStopped({ reason: 'Cancel' })
                }

                const reason = stopReason()

                if (reason) {
                  return yield* new ToolStopped({ reason })
                }

                committed = true

                const value = yield* start()

                if (discard) {
                  onDiscard(discard(value))
                }

                return value
              }),
            ),
        }
      : undefined

    const work = tool.value.prepare(call.arguments, identity.nested !== undefined).pipe(
      Effect.flatMap((invoke) => {
        const execution = (identity.nested && effectFree ? Effect.void : started).pipe(
          Effect.andThen(effectFree ? Effect.void : store.settle(threadId)),
          Effect.andThen(Effect.suspend(() => directories.forThread(threadId))),
          Effect.flatMap(
            Effect.fnUntraced(function* (workingDirectory) {
              if (
                (!effectFree && !(yield* authorize)) ||
                Deferred.isDoneUnsafe(run.cancel) ||
                (control && stopReason())
              ) {
                return cancelled
              }

              const content = yield* invoke.run({ ...identity, workingDirectory }, control)

              return { _tag: 'Completed', content } satisfies ToolOutcome
            }),
          ),
        )

        return withToolLock(invoke.lockMode, run.lock, execution)
      }),
      Effect.catchTag('ToolStopped', () => Effect.succeed(cancelled)),
      Effect.catchTag('ToolFailure', ({ message }) =>
        Effect.succeed<ToolOutcome>({ _tag: 'Failed', message }),
      ),
      Effect.catchDefect(() =>
        Effect.succeed<ToolOutcome>({ _tag: 'Failed', message: 'Tool execution failed' }),
      ),
    )

    const outcome = yield* Effect.raceFirst(
      work,
      requested.pipe(
        Effect.andThen(
          Effect.suspend(() => (committed ? Effect.never : Effect.succeed(cancelled))),
        ),
      ),
    )

    return denied ? yield* denied : outcome
  })

  const execute = (
    threadId: ThreadId,
    run: ToolRun,
    call: ToolInvocation,
    project?: ToolOutcomeProjection,
    stop: Deferred.Deferred<void> = run.cancel,
    pending?: PendingItem,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { toolCallId, nested } = call
        const runId = run.id
        const topLevel = { threadId, runId, toolCallId }
        const output = captureOutput()

        const identity = nested ? { ...topLevel, nested } : topLevel

        let discard = Effect.void
        let cellDelivery: CellDelivery | undefined

        const event = { _tag: 'ToolCallStarted', runId, toolCallId } as const

        const recorded = nested
          ? yield* stageCall(store, threadId, {
              ...event,
              nested: { ...nested, name: call.name, arguments: call.arguments },
            })
          : undefined

        const started = recorded
          ? Deferred.await(recorded)
          : (pending?.start ?? stageEvent(store, threadId, event))

        return yield* Effect.gen(function* () {
          const exit = yield* Effect.exit(
            restore(
              runTool(
                identity,
                run,
                call,
                stop,
                (release) => {
                  discard = release
                },
                (delivery) => {
                  cellDelivery = delivery
                },
                started,
              ),
            ),
          )

          if (pending) {
            yield* pending.committed
          }

          const outcome: ToolOutcome = Exit.isFailure(exit)
            ? Cause.hasInterruptsOnly(exit.cause)
              ? { _tag: 'Cancelled' }
              : { _tag: 'Failed', message: 'Tool execution failed' }
            : project
              ? yield* project(exit.value, identity)
              : exit.value

          const finished = {
            _tag: 'ToolCallFinished',
            runId,
            toolCallId,
            outcome,
            ...(cellDelivery && Exit.isSuccess(exit) && { cellDelivery }),
          } as const

          yield* Effect.annotateCurrentSpan('outcome', outcome._tag)

          yield* refuseDiscarded(recorded)

          const persist =
            discard === Effect.void
              ? (event: ThreadEventData) =>
                  stageEvent(store, threadId, event, output.forOutcome(outcome))
              : (event: ThreadEventData) =>
                  store.append(threadId, event, output.forOutcome(outcome))

          yield* persist(nested ? { ...finished, nested } : finished)

          if (outcome._tag === 'Completed') {
            discard = Effect.void
          }

          yield* exit

          return outcome
        }).pipe(
          Effect.provideService(RetainToolOutput, nested ? undefined : output.retain),
          Effect.ensuring(Effect.suspend(() => discard)),
        )
      }),
    ).pipe(
      Effect.withSpan(
        'ToolPipeline.call',
        {
          attributes: {
            tool: call.name,
            threadId,
            runId: run.id,
            toolCallId: call.toolCallId,
            nested: call.nested !== undefined,
          },
        },
        { captureStackTrace: false },
      ),
    )

  const invoke = (
    threadId: ThreadId,
    run: ToolRun,
    call: ToolInvocation,
    project?: ToolOutcomeProjection,
    stop?: Deferred.Deferred<void>,
  ) => execute(threadId, run, call, project, stop)

  const dispatch = Effect.fnUntraced(function* (
    {
      request,
      run,
      stop,
    }: {
      readonly request: Pick<ModelRequest, 'threadId' | 'runId' | 'responseId'>
      readonly run: ToolRun
      readonly stop: Deferred.Deferred<void>
    },
    item: Extract<TurnItem, { _tag: 'ToolCall' }>,
    project: ToolOutcomeProjection,
    scope: Scope.Scope,
    end?: Extract<ThreadEventData, { _tag: 'ResponseEnded' }>,
  ) {
    const { threadId, runId, responseId } = request
    const { toolCallId, name, arguments: args } = item
    const call = { toolCallId, name, arguments: args }
    const completed = { _tag: 'ItemCompleted', runId, responseId, item } as const
    const started = { _tag: 'ToolCallStarted', runId, toolCallId } as const
    const receipt = yield* Deferred.make<boolean, ThreadStoreError>()

    const committed = Deferred.await(receipt)

    let readyToStart = false

    const start = Effect.gen(function* () {
      readyToStart = true

      const batched = yield* Effect.uninterruptible(committed)

      if (!batched) {
        yield* stageEvent(store, threadId, started)
      }
    })

    return yield* Effect.gen(function* () {
      const fiber = yield* Effect.forkIn(
        execute(threadId, run, call, project, stop, { start, committed }).pipe(Effect.asVoid),
        scope,
        { startImmediately: true },
      )

      const batched = readyToStart

      const endCommitted =
        batched &&
        end !== undefined &&
        !Deferred.isDoneUnsafe(stop) &&
        !Deferred.isDoneUnsafe(run.cancel)

      if (endCommitted) {
        yield* stageBatch(store, threadId, [completed, started, end])
      } else if (batched) {
        yield* stageBatch(store, threadId, [completed, started])
      } else {
        yield* stageEvent(store, threadId, completed)
      }

      return { fiber, batched, endCommitted }
    }).pipe(
      Effect.onExit((exit) =>
        Deferred.done(
          receipt,
          Exit.map(exit, ({ batched }) => batched),
        ),
      ),
      Effect.map(({ fiber, endCommitted }) => ({ fiber, endCommitted })),
    )
  })

  return Object.assign(invoke, { dispatch })
}
