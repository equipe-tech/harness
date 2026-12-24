import { RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect } from 'effect'

import type { CodeModeCells } from './code-mode-cells.ts'
import { ProviderError } from './model-provider.ts'
import { firstRequest } from './response-recovery.ts'
import type { OpenResponse } from './response-recovery.ts'
import { closeCancelledRun } from './run-cancellation.ts'
import { nextRun, resumeRun } from './run-decision.ts'
import type { ActiveDecision } from './run-decision.ts'
import { recordRunEnd } from './task-delegation.ts'
import { idle, makeRun } from './thread-control.ts'
import type { Run, ThreadControl } from './thread-control.ts'
import type { PendingInput } from './thread-projections.ts'
import { projectThreadRun } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'

const sameRun = (next: ReturnType<typeof resumeRun>, run: Run): next is ActiveDecision =>
  next._tag !== 'Idle' && next._tag !== 'Park' && next._tag !== 'Start' && next.runId === run.id

export const runDecisionExecution = ({
  threadId,
  done,
  control,
  cells,
  store,
  openResponse,
}: {
  readonly threadId: ThreadId
  readonly done: Run['done']
  readonly control: ThreadControl
  readonly cells: CodeModeCells['Service']
  readonly store: ThreadStore['Service']
  readonly openResponse: OpenResponse
}) => {
  let deferredOutputLimit: ProviderError | undefined

  const startRun = Effect.fnUntraced(function* (
    history: ReadonlyArray<ThreadEvent>,
    input: ReadonlyArray<PendingInput>,
  ) {
    const run = yield* makeRun(store, threadId, RunId.make(crypto.randomUUID()), [], done)

    return yield* openResponse(run, history, input, { ...firstRequest, fresh: true })
  })

  type Limit = { reason: 'OutputLimitReached'; message: string }

  const afterEnd = Effect.fnUntraced(function* (
    failure: Limit | undefined,
    followUp: boolean,
    refresh?: 'Revalidate',
  ) {
    control.phase = idle

    if (failure) {
      deferredOutputLimit = new ProviderError(failure)
    }

    if (followUp) {
      const saved = yield* store.readForRun(threadId, undefined, refresh)

      if (projectThreadRun(saved).runId !== undefined) {
        return idle
      }

      const next = nextRun(saved)

      return next._tag === 'Start' ? yield* startRun(saved, next.input) : idle
    }

    return deferredOutputLimit ? yield* deferredOutputLimit : idle
  })

  const leave = (run: Run) =>
    Effect.andThen(closeCancelledRun(cells, threadId, run), afterEnd(undefined, true, 'Revalidate'))

  const canFinish = Effect.fnUntraced(function* (run: Run, owned: boolean) {
    const owner = { threadId, runId: run.id }

    if (owned && !(yield* cells.hasRun(owner))) {
      return true
    }

    if (yield* store.settle(threadId)) {
      return false
    }

    yield* cells.closeRun(owner, 'RunEnded')

    return !owned || !(yield* store.settle(threadId))
  })

  const proceed = Effect.fnUntraced(function* (
    run: Run,
    history: ReadonlyArray<ThreadEvent>,
    action: ActiveDecision,
    retries: number,
  ) {
    let failure: Limit | undefined
    const owned = yield* store.owned(threadId)

    while (true) {
      if (action._tag === 'Continue') {
        return yield* openResponse(run, history, action.input, { ...firstRequest, retries })
      }

      failure =
        action._tag === 'OutputLimitReached'
          ? {
              reason: action._tag,
              message: 'The answer is incomplete because the model reached its output limit.',
            }
          : undefined

      if (
        (yield* canFinish(run, owned)) &&
        (yield* recordRunEnd(store, threadId, run.id, history, failure, owned))
      ) {
        break
      }

      history = yield* store.readForRun(threadId)

      const current = projectThreadRun(history)
      const next = resumeRun(history, current.runId, current.failure !== undefined)

      if (!sameRun(next, run)) {
        return yield* leave(run)
      }

      action = next
    }

    return yield* afterEnd(failure, action.followUp)
  })

  return { startRun, proceed, leave }
}
