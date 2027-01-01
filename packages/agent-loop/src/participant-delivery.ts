import type { ThreadId } from '@harness/contracts/ids'

import { coordinationAccessSql, coordinationBindings } from './coordination-append.ts'
import type { CoordinationGuard } from './coordination-append.ts'

export type ParticipantGuard = {
  readonly conversation: ThreadId
  readonly after: number
}

const linked = `
  SELECT 1 FROM thread_participants link
  JOIN threads source ON source.id = link.conversation
  JOIN threads target ON target.id = link.participant
  WHERE link.conversation = ?1 AND link.participant = ?2
    AND source.read_only = 0 AND target.read_only = 0
    AND source.side_access IS NULL AND target.side_access IS NULL
    AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = source.id)
`

const participantDeliverySql = `
  ${linked}
    AND ?3 = (SELECT COALESCE(MAX(sequence), 0) FROM thread_events WHERE thread_id = target.id)
    AND NOT EXISTS (SELECT 1 FROM background_waits WHERE thread_id = target.id)
    AND NOT EXISTS (SELECT 1 FROM request_waits WHERE thread_id = target.id)
    AND EXISTS (${coordinationAccessSql})
`

const participantBindings = (target: ThreadId, { conversation, after }: ParticipantGuard) => [
  conversation,
  target,
  after,
  ...coordinationBindings({ coordination: { source: conversation, target } }),
]

const participantAnswerSql = `${linked} AND EXISTS (${coordinationAccessSql})`

export const coordinationAppend = (
  destination: ThreadId,
  guard: CoordinationGuard | ParticipantGuard,
) => {
  if ('conversation' in guard) {
    return { query: participantDeliverySql, bindings: participantBindings(destination, guard) }
  }

  const { source, participantAnswer } = guard.coordination

  if (participantAnswer) {
    return {
      query: participantAnswerSql,
      bindings: [
        destination,
        source,
        ...coordinationBindings({ coordination: { source: destination, target: source } }),
      ],
    }
  }

  return { query: coordinationAccessSql, bindings: coordinationBindings(guard) }
}
