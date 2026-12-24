import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { AttachmentId } from '@harness/contracts/input-attachment'
import type { Mention } from '@harness/contracts/mention'
import type { Delivery } from '@harness/contracts/thread-event'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Option, RcMap } from 'effect'
import type { Scope } from 'effect'

import type { AttachmentStore } from './attachment-store.ts'
import type { ProviderError } from './model-provider.ts'
import {
  claimInput,
  recordRunCancellation,
  stopCurrentRun,
  stopPausedRun,
  withdrawInput,
} from './run-cancellation.ts'
import { runThread } from './run-kernel.ts'
import type { RunPorts } from './run-kernel.ts'
import { recoverRun, runStartReader } from './run-recovery.ts'
import { asCommand } from './staged-commands.ts'
import { interruptResponse, makeControl } from './thread-control.ts'
import type { Run, ThreadControl } from './thread-control.ts'
import { commitThreadInput, continuationInput, inputReceipt } from './thread-input.ts'
import type { InputRejection, QuestionAnswerInput, Receipt } from './thread-input.ts'
import { activeRun, pendingInput } from './thread-projections.ts'
import type { ThreadStoreError } from './thread-store.ts'

type AttemptInput = {
  readonly inputId: InputId
  readonly text: string
  readonly attachmentIds?: ReadonlyArray<AttachmentId> | undefined
  readonly account?: string | undefined
  readonly answer?: QuestionAnswerInput | undefined
  readonly mentions?: ReadonlyArray<Mention> | undefined
  readonly continuation?: boolean | undefined
  readonly model?: string | undefined
}

export type AgentAttempt = {
  readonly receipt: (
    request: SubmitThreadInput,
  ) => Effect.Effect<
    { readonly prior: Option.Option<Receipt>; readonly queued: boolean } | undefined,
    ThreadStoreError | Effect.Error<ReturnType<typeof inputReceipt>>
  >
  readonly submit: (
    input: AttemptInput,
    mode: 'Run' | 'Hold',
  ) => Effect.Effect<void, ThreadStoreError | InputRejection>
}

export type AgentCommands = {
  readonly beginAttempt: (
    threadId: ThreadId,
    received?: (inputId: InputId) => void,
  ) => Effect.Effect<AgentAttempt, ThreadStoreError, Scope.Scope>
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
  readonly run: (threadId: ThreadId) => Effect.Effect<void, ProviderError | ThreadStoreError>
}

const awaitDone = (done: Run['done'] | undefined) => (done ? Deferred.await(done) : Effect.void)

export const makeAgentKernel = (
  ports: RunPorts,
  imageInput: boolean,
  attachments: AttachmentStore['Service'] | undefined,
) =>
  Effect.gen(function* () {
    const { store, cells } = ports
    const readRunStart = yield* runStartReader(store)
    const threads = yield* RcMap.make({ lookup: (_threadId: ThreadId) => makeControl })
    const pausedRuns = new Map<ThreadId, Run>()
    const runtime = { ...ports, pausedRuns, readRunStart }

    const cancelIdle = (threadId: ThreadId, requested: RunId | undefined) =>
      Effect.gen(function* () {
        const events = yield* store.read(threadId)
        const runId = Option.getOrUndefined(activeRun(events))

        if (runId === undefined || (requested !== undefined && runId !== requested)) {
          return
        }

        const paused = pausedRuns.get(threadId)

        if (paused?.id !== runId) {
          yield* recoverRun(store, threadId, events)
        }

        yield* recordRunCancellation(store, threadId, runId, events)

        pausedRuns.delete(threadId)

        if (paused?.id === runId) {
          return yield* stopPausedRun(store, cells, threadId, paused)
        }

        yield* cells.closeRun({ threadId, runId }, 'Cancelled')
      })

    const cancelHeld = Effect.fnUntraced(function* (
      threadId: ThreadId,
      control: ThreadControl,
      requested?: RunId,
    ) {
      const { phase } = control

      if (phase._tag === 'Idle') {
        yield* cancelIdle(threadId, requested)

        return
      }

      if (requested !== undefined && phase.run.id !== requested) {
        return
      }

      if (phase._tag !== 'Ended' && !Deferred.isDoneUnsafe(phase.run.cancel)) {
        const events = yield* store.read(threadId)

        yield* recordRunCancellation(store, threadId, phase.run.id, events)

        yield* store.recover(threadId, stopCurrentRun(control))
      }

      return phase.run.done
    })

    const guarded = <A, E>(
      threadId: ThreadId,
      use: (control: ThreadControl) => Effect.Effect<A, E>,
      stage = false,
    ) =>
      Effect.scoped(
        Effect.flatMap(RcMap.get(threads, threadId), (control) =>
          control.gate.withPermit(
            Effect.uninterruptible(stage ? use(control) : asCommand(use(control))),
          ),
        ),
      )

    const commit = (
      threadId: ThreadId,
      submission: Parameters<typeof commitThreadInput>[2],
      stage = false,
    ) =>
      guarded(
        threadId,
        (control) =>
          commitThreadInput(store, threadId, submission, imageInput, attachments, stage).pipe(
            Effect.tap(({ interrupt }) => (interrupt ? interruptResponse(control) : Effect.void)),
            Effect.map(({ inputId }) => inputId),
          ),
        stage,
      )

    const beginAttempt: AgentCommands['beginAttempt'] = (threadId, received) =>
      Effect.gen(function* () {
        const owned = yield* store.own(threadId, (event) => {
          if (event._tag === 'InputQueued' || event._tag === 'QuestionAnswered') {
            received?.(event.inputId)
          }
        })

        return {
          receipt: (request) =>
            owned
              ? Effect.gen(function* () {
                  const history = yield* store.readForRun(threadId, request.inputId)
                  const prior = yield* inputReceipt(history, request)

                  const queued =
                    Option.exists(prior, ({ resume }) => resume === 'Queued') &&
                    pendingInput(history).some(({ inputId }) => inputId === request.inputId)

                  return { prior, queued }
                })
              : Effect.succeed(undefined),
          submit: (input, mode) => {
            const submission = input.continuation
              ? continuationInput(input.inputId, input.model)
              : {
                  ...input,
                  delivery: 'Interrupt' as const,
                  mentions: input.mentions ?? [],
                  attachmentIds: input.attachmentIds ?? [],
                  account: input.account,
                }

            return commit(threadId, submission, owned && mode === 'Run').pipe(
              Effect.map((inputId) => (owned ? undefined : received?.(inputId))),
            )
          },
        } satisfies AgentAttempt
      })

    return {
      beginAttempt,
      submit: (
        threadId,
        text,
        delivery,
        inputId,
        attachmentIds = [],
        account,
        answer,
        mentions = [],
      ) => commit(threadId, { text, delivery, inputId, attachmentIds, mentions, account, answer }),
      requestContinuation: (threadId, inputId, model) =>
        commit(threadId, continuationInput(inputId, model)),
      cancel: (threadId, requested) =>
        guarded(threadId, (control) => cancelHeld(threadId, control, requested)).pipe(
          Effect.flatMap(awaitDone),
        ),
      cancelInput: (threadId, inputId) =>
        guarded(threadId, (control) =>
          Effect.gen(function* () {
            const joined = yield* claimInput(store, threadId, inputId)

            if (Option.isSome(joined)) {
              return yield* cancelHeld(threadId, control, joined.value)
            }
          }),
        ).pipe(Effect.flatMap(awaitDone)),
      withdrawInput: (threadId, inputId) =>
        guarded(threadId, () => withdrawInput(store, threadId, inputId)),
      run: (threadId) =>
        Effect.scoped(
          Effect.flatMap(RcMap.get(threads, threadId), (control) =>
            control.runner.withPermit(runThread(runtime, threadId, control)),
          ),
        ),
    } satisfies AgentCommands
  })
