import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import { writtenReferences } from '@harness/contracts/mention'
import type {
  MessageParticipant,
  ParticipantView,
  ShareParticipantAnswer,
} from '@harness/contracts/participants'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Clock, Context, Effect, Layer, Stream } from 'effect'
import { SqlClient } from 'effect/sql'

import { shareParticipantAnswer } from './participant-notice.ts'
import { participantLinks, participantView } from './participant-view.ts'
import { pace, watchChanges } from './thread-changes.ts'
import { ThreadExecution } from './thread-execution.ts'
import { readOnly, unavailable } from './workspace-unavailable.ts'

const watch = (
  sql: SqlClient.SqlClient,
  { changes, agentBusy }: ThreadExecution['Service'],
  conversation: ThreadId,
  rosterOnly: boolean,
) =>
  Stream.suspend(() => {
    let previous: ParticipantView | undefined
    let archiveRevision = changes.archiveRevision()

    const subscription = changes.subscribeRelated((id, change) => {
      if (change === 'Read' || (rosterOnly && change !== 'Interactive')) {
        return false
      }

      if (!previous || previous.participants.includes(id)) {
        return true
      }

      return (
        change === 'Interactive' &&
        (id === conversation ||
          id === previous.origin ||
          changes.archiveRevision() !== archiveRevision)
      )
    })

    return watchChanges(subscription, '1 minute', (inbox, clock) => {
      const reads = pace(clock, 250_000_000n)

      const take = inbox.takeAfter((pending) =>
        pending.has('Interactive') ? 0n : reads.remaining(),
      )

      return Effect.gen(function* () {
        if (previous) {
          yield* take
        }

        previous = undefined

        archiveRevision = changes.archiveRevision()

        reads.mark()

        previous = yield* participantView(sql, conversation, agentBusy, rosterOnly)

        return previous
      })
    }).pipe(Stream.changes)
  })

const makeParticipants = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const execution = yield* ThreadExecution

  const message = Effect.fnUntraced(function* ({
    conversation,
    participant,
    inputId,
    text,
  }: MessageParticipant) {
    if (writtenReferences(text).length > 0) {
      return yield* new WorkspaceError({ reason: 'InvalidInput' })
    }

    const requestedAt = yield* Clock.currentTimeMillis

    const links = yield* sql
      .withTransaction(participantLinks(sql, conversation))
      .pipe(Effect.mapError((error) => (error instanceof WorkspaceError ? error : unavailable())))

    if (!links.collaboration) {
      return yield* new WorkspaceError({ reason: 'Unauthorized' })
    }

    if (!links.participants.includes(participant)) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }

    const receipt = yield* execution.submit({ id: participant, inputId, text }, [], {
      deferred: { conversation, requestedAt },
    })

    execution.changes.publish(participant, 'Interactive')

    return receipt
  })

  return {
    message,
    share: (request: ShareParticipantAnswer) => shareParticipantAnswer(sql, execution, request),
    watch: (id: ThreadId, rosterOnly = false) => watch(sql, execution, id, rosterOnly),
  }
})

export class Participants extends Context.Service<
  Participants,
  {
    readonly message: (request: MessageParticipant) => Effect.Effect<InputId, WorkspaceError>
    readonly share: (request: ShareParticipantAnswer) => Effect.Effect<void, WorkspaceError>
    readonly watch: (
      id: ThreadId,
      rosterOnly?: boolean,
    ) => Stream.Stream<ParticipantView, WorkspaceError>
  }
>()('@harness/server/Participants') {
  static readonly layer = (database: string) =>
    Layer.effect(Participants, makeParticipants).pipe(Layer.provide(threadDatabaseReader(database)))

  static readonly readOnly = Layer.succeed(Participants, {
    message: readOnly,
    share: readOnly,
    watch: () => Stream.fromEffect(readOnly()),
  })
}
