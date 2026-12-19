import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect } from 'effect'

import { CommandSessions } from './command-sessions.ts'

export const openCommandSessions = (events: ReadonlyArray<ThreadEvent>) => {
  const open = new Map<number, RunId>()

  for (const event of events) {
    if (event._tag === 'CommandSessionOpened') {
      open.set(event.sessionId, event.runId)
    } else if (event._tag === 'CommandSessionClosed') {
      open.delete(event.sessionId)
    }
  }

  return open
}

export const closeLostCommandSessions = Effect.fnUntraced(function* (threadId: ThreadId) {
  const store = yield* ThreadStore
  const sessions = yield* CommandSessions
  const open = openCommandSessions(yield* store.readForRun(threadId))

  if (open.size === 0) {
    return
  }

  const held = yield* sessions.sessionIds(threadId)

  const lost = Array.from(open).flatMap(([sessionId, runId]) =>
    held.has(sessionId)
      ? []
      : [{ _tag: 'CommandSessionClosed', runId, sessionId, reason: 'Lost' } as const],
  )

  if (lost.length > 0) {
    yield* store.appendBatch(threadId, lost)
  }
})
