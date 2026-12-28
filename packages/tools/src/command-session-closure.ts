import { runInputs } from '@harness/agent-loop/run-authority'
import { queuedInputs } from '@harness/agent-loop/thread-projections'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { BackgroundCommand } from '@harness/contracts/background-command'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Struct } from 'effect'

import { CommandSessions } from './command-sessions.ts'

const startsFromWake = (events: ReadonlyArray<ThreadEvent>) => {
  const { runId } = projectThreadRun(events)
  const inputs = [...(runId ? runInputs(events, runId) : []), ...queuedInputs(events)]

  return (
    inputs.length > 0 &&
    inputs.every((input) => input?._tag === 'InputQueued' && (input.origin ?? input.background))
  )
}

export const closeLostCommandSessions = Effect.fnUntraced(function* (
  threadId: ThreadId,
  open: ReadonlyMap<number, RunId>,
) {
  const store = yield* ThreadStore
  const sessions = yield* CommandSessions
  const held = yield* sessions.sessionIds(threadId)

  if (Array.from(open.keys()).every((sessionId) => held.has(sessionId))) {
    return false
  }

  const events = yield* store.read(threadId)
  const waits = startsFromWake(events) ? yield* store.backgroundWaits(threadId) : []

  const owed = new Set(
    waits.flatMap(({ id, ready, inputId }) => (ready && inputId === null ? [id] : [])),
  )

  const commands = new Map<number, BackgroundCommand | undefined>()

  for (const event of events) {
    if (event._tag === 'CommandSessionOpened') {
      commands.set(event.sessionId, event.background)
    }
  }

  const lost = Array.from(open).flatMap(([sessionId, runId]) => {
    if (held.has(sessionId) || owed.has(sessionId)) {
      return []
    }

    const command = commands.get(sessionId)

    return [
      {
        _tag: 'CommandSessionClosed',
        runId,
        sessionId,
        reason: 'Lost',
        ...(command && { lost: Struct.pick(command, ['name', 'completion']) }),
      } as const,
    ]
  })

  if (lost.length > 0) {
    yield* store.appendBatch(threadId, lost)
  }

  return lost.length > 0
})
