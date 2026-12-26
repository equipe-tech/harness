import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { BackgroundCommand } from '@harness/contracts/background-command'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, Struct } from 'effect'

import { CommandSessions } from './command-sessions.ts'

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

  const commands = new Map<number, BackgroundCommand | undefined>()

  for (const event of yield* store.read(threadId)) {
    if (event._tag === 'CommandSessionOpened') {
      commands.set(event.sessionId, event.background)
    }
  }

  const lost = Array.from(open).flatMap(([sessionId, runId]) => {
    if (held.has(sessionId)) {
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

  yield* store.appendBatch(threadId, lost)

  return true
})
