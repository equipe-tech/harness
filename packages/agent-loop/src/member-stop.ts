import { RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import { writtenByUser } from './run-authority.ts'
import { activeRun, queuedInputs } from './thread-projections.ts'
import { projectThreadRun, runLifecycleTags } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'
import type { ThreadStoreError } from './thread-store.ts'

type MemberStop = 'Stopped' | 'AlreadyStopped' | 'Continued'

export type MemberStopAttempt = MemberStop | 'Busy' | { readonly running: RunId }

const lastSequence = (
  events: ReadonlyArray<ThreadEvent>,
  matches: (event: ThreadEvent) => boolean,
) => events.findLast(matches)?.sequence ?? 0

const stoppedByUser = (event: ThreadEvent) =>
  event._tag === 'RunCancelled' && !event.source && !event.cause

const sentByUser = (event: ThreadEvent) =>
  event._tag === 'QuestionAnswered' ||
  (event._tag === 'InputQueued' && !event.origin && !event.background)

const lifecycle = new Set<string>(runLifecycleTags)

const answeredStop = (
  events: ReadonlyArray<ThreadEvent>,
  since: number,
): MemberStop | undefined => {
  const sent = lastSequence(events, sentByUser)

  if (sent <= since) {
    return undefined
  }

  return lastSequence(events, stoppedByUser) > sent ? 'Stopped' : 'Continued'
}

export const answeredAttempt = (
  events: ReadonlyArray<ThreadEvent>,
  since: number,
): MemberStopAttempt => {
  const answered = answeredStop(events, since)
  const running = activeRun(events)

  return answered ?? (Option.isSome(running) ? { running: running.value } : 'Busy')
}

export const stopSavedMember = Effect.fnUntraced(function* (
  threadId: ThreadId,
  since: number,
): Effect.fn.Return<MemberStopAttempt, ThreadStoreError, ThreadStore> {
  const store = yield* ThreadStore
  const events = yield* store.read(threadId)
  const answered = answeredStop(events, since)

  if (answered) {
    return answered
  }

  const running = activeRun(events)

  if (Option.isSome(running)) {
    return { running: running.value }
  }

  const stop = lastSequence(events, stoppedByUser)

  const stopped =
    stop > lastSequence(events, sentByUser) &&
    stop === lastSequence(events, ({ _tag }) => lifecycle.has(_tag))

  const queued = queuedInputs(events).filter((input) => !writtenByUser(input))
  const runId = projectThreadRun(events).lastRunId ?? RunId.make(crypto.randomUUID())

  const batch = [
    ...queued.map(({ inputId }) => ({ _tag: 'InputWithdrawn', inputId }) as const),
    ...(stopped ? [] : [{ _tag: 'RunCancelled', runId, afterEnd: true } as const]),
  ]

  if (batch.length > 0) {
    const saved = yield* store.appendBatch(threadId, batch, undefined, {
      threadId,
      after: lastSequence(events, () => true),
      tags: [...runLifecycleTags, 'InputQueued'],
    })

    if (!saved.length) {
      return 'Busy' as const
    }
  }

  return stopped && stop <= since ? ('AlreadyStopped' as const) : ('Stopped' as const)
})
