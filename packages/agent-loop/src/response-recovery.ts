import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import { hasRequestImages } from './model-provider.ts'
import type { ModelRequest, ProviderError } from './model-provider.ts'
import { scheduleRetry } from './response-retry.ts'
import type { AccountChoice } from './run-account.ts'
import type { Run, Streaming } from './run-response.ts'
import { pendingInput, runAccount, runBindings } from './thread-projections.ts'
import type { PendingInput } from './thread-projections.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'

export type RequestStart = {
  readonly dispatchWake?: Streaming['dispatchWake']
  readonly retrySequence?: number | undefined
  readonly overflow?: { readonly failure: ProviderError; readonly hadMemory: boolean }
  readonly compactedForOverflow: boolean
  readonly withheldForRejection: boolean
  readonly retries: number
  readonly startAt: number
  readonly firstAcceptedSequence?: number | undefined
}

export const firstRequest: RequestStart = {
  compactedForOverflow: false,
  withheldForRejection: false,
  retries: 0,
  startAt: 0,
}

type CarriedState = Pick<
  Streaming,
  'compactedForOverflow' | 'withheldForRejection' | 'retries' | 'dispatchWake' | 'retrySequence'
>

const carried = ({
  compactedForOverflow,
  withheldForRejection,
  retries,
  dispatchWake,
  retrySequence,
}: CarriedState) => ({
  ...firstRequest,
  compactedForOverflow,
  withheldForRejection,
  retries,
  dispatchWake,
  retrySequence,
})

export const requestAfter = (
  phase: CarriedState & {
    readonly request: Pick<ModelRequest, 'firstAcceptedSequence'>
  },
  { ended, superseded }: { readonly ended: Option.Option<unknown>; readonly superseded: boolean },
): RequestStart =>
  superseded
    ? {
        ...carried(phase),
        firstAcceptedSequence: phase.request.firstAcceptedSequence,
      }
    : { ...firstRequest, retries: Option.isSome(ended) ? 0 : phase.retries }

const interruptInput = (history: ReadonlyArray<ThreadEvent>) =>
  pendingInput(history).filter(({ delivery }) => delivery === 'Interrupt')

export const recoverResponse = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  openResponse: (
    run: Run,
    history: ReadonlyArray<ThreadEvent>,
    input: ReadonlyArray<PendingInput>,
    start: RequestStart,
  ) => Effect.Effect<Streaming, ThreadStoreError | ProviderError>,
  failRun: (
    run: Run,
    failure: ProviderError,
  ) => Effect.Effect<never, ThreadStoreError | ProviderError>,
  accounts: AccountChoice,
) => {
  const fallBack = (phase: Streaming, { teamLimit }: ProviderError) =>
    Effect.gen(function* () {
      const history = yield* store.readForRun(threadId)
      const input = interruptInput(history)

      if (teamLimit) {
        return input.length > 0
          ? Option.some(yield* openResponse(phase.run, history, input, carried(phase)))
          : Option.none()
      }

      const current = Option.getOrUndefined(runAccount(history, phase.run.id))

      if (current === undefined) {
        return Option.none()
      }

      const next = yield* accounts.fallback(new Set(runBindings(history, phase.run.id)))

      if (next === undefined) {
        return Option.none()
      }

      const bound = yield* store.append(threadId, {
        _tag: 'ProviderAccountBound',
        runId: phase.run.id,
        account: next,
        fallbackFrom: current,
      })

      return Option.some(yield* openResponse(phase.run, [...history, bound], input, carried(phase)))
    })

  const retryOrFail = (phase: Streaming, failure: ProviderError) =>
    Effect.gen(function* () {
      const history = yield* store.readForRun(threadId)
      const input = interruptInput(history)
      const retry = yield* scheduleRetry(store, phase, failure, input.length > 0)

      if (Option.isNone(retry)) {
        return yield* failRun(phase.run, failure)
      }

      const { scheduled, start } = retry.value

      return yield* openResponse(phase.run, [...history, scheduled], input, {
        ...carried(phase),
        ...start,
        retrySequence: scheduled.sequence,
      })
    })

  return Effect.fnUntraced(function* (phase: Streaming, failure: ProviderError, produced: boolean) {
    if (!produced && failure.reason === 'ContextOverflow' && !phase.compactedForOverflow) {
      const history = yield* store.readForRun(threadId)

      return yield* openResponse(phase.run, history, interruptInput(history), {
        ...carried(phase),
        overflow: { failure, hadMemory: phase.request.memory !== undefined },
        compactedForOverflow: true,
      })
    }

    if (
      !produced &&
      failure.reason === 'ImageRejected' &&
      !phase.withheldForRejection &&
      hasRequestImages(phase.request.messages)
    ) {
      const history = yield* store.readForRun(threadId)
      const accepted = history.findLast(({ _tag }) => _tag === 'InputAccepted')

      if (accepted) {
        const withheld = yield* store.append(threadId, {
          _tag: 'AttachmentsWithheld',
          runId: phase.run.id,
          through: accepted.sequence,
        })

        return yield* openResponse(phase.run, [...history, withheld], [], {
          ...carried(phase),
          withheldForRejection: true,
        })
      }
    }

    if (failure.reason === 'UsageLimitReached') {
      return yield* Effect.flatMap(
        fallBack(phase, failure),
        Option.match({ onNone: () => retryOrFail(phase, failure), onSome: Effect.succeed }),
      )
    }

    return yield* retryOrFail(phase, failure)
  })
}
