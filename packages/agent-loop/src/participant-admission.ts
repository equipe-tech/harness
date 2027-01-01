import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Cause, Effect } from 'effect'

import { withdrawInput } from './run-cancellation.ts'
import { AgentInputGuard } from './thread-input.ts'
import type { PendingInput, RunAdmission } from './thread-projections.ts'
import type { ThreadStore } from './thread-store.ts'

export const guardParticipantAdmission = <A, E>(
  launch: Effect.Effect<A, E>,
  history: ReadonlyArray<ThreadEvent>,
  input: PendingInput | undefined,
) =>
  input?.conversation === undefined
    ? launch
    : Effect.provideService(launch, AgentInputGuard, {
        inputIds: [input.inputId],
        guard: {
          conversation: input.conversation,
          after: history.at(-1)?.sequence ?? 0,
          receipt: { inputId: input.inputId, sequence: input.sequence },
        },
      })

export const settleFailedAdmission =
  (store: ThreadStore['Service'], id: ThreadId, admission: RunAdmission | undefined) =>
  <A, E>(launch: Effect.Effect<A, E>) => {
    if (typeof admission !== 'object' || !('conversation' in admission)) {
      return launch
    }

    return launch.pipe(
      Effect.onErrorIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        () =>
          withdrawInput(store, id, admission.inputId, admission.conversation).pipe(
            Effect.retry({ times: 1 }),
            Effect.catch(({ operation }) =>
              Effect.logWarning('Could not withdraw the directed input after launch failed.', {
                id,
                operation,
              }),
            ),
          ),
      ),
    )
  }
