import { openCommandSessions } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { CommandSessions } from './command-sessions.ts'

export { openCommandSessions }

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
