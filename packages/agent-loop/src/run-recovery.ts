import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Context, Effect, Option } from 'effect'

import { openCommandSessions, recoverCells, recoveryEvents } from './thread-projections.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'

export class CommandSessionRecovery extends Context.Service<
  CommandSessionRecovery,
  (threadId: ThreadId, open: ReadonlyMap<number, RunId>) => Effect.Effect<boolean, ThreadStoreError>
>()('@harness/agent-loop/CommandSessionRecovery') {}

export const runStartReader = Effect.fnUntraced(function* (store: ThreadStore['Service']) {
  const recovery = yield* Effect.serviceOption(CommandSessionRecovery)

  if (Option.isNone(recovery)) {
    return store.readForRun
  }

  return Effect.fnUntraced(function* (threadId: ThreadId) {
    const events = yield* store.readForRun(threadId)
    const open = openCommandSessions(events)

    if (open.size === 0 || !(yield* recovery.value(threadId, open))) {
      return events
    }

    return yield* store.readForRun(threadId)
  })
})

export const recoverRun = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
) =>
  Effect.forEach([...recoveryEvents(events), ...recoverCells(events)], (event) =>
    store.append(threadId, event),
  )
