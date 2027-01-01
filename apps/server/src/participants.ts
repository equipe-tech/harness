import {
  ReaderPriority,
  threadDatabaseReader,
  ThreadReadPolicy,
} from '@harness/agent-loop/thread-database'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import { writtenReferences } from '@harness/contracts/mention'
import type {
  MessageParticipant,
  ParticipantView,
  ShareParticipantAnswer,
} from '@harness/contracts/participants'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Clock, Context, Effect, Layer, Semaphore, Stream } from 'effect'
import { SqlClient } from 'effect/sql'

import { shareParticipantAnswer } from './participant-notice.ts'
import { participantLinks, participantView, refreshParticipantView } from './participant-view.ts'
import { pace, watchChanges } from './thread-changes.ts'
import { ThreadExecution } from './thread-execution.ts'
import { readOnly, unavailable } from './workspace-unavailable.ts'

const makeWatchReads = Effect.gen(function* () {
  const foreground = yield* Semaphore.make(2)
  const background = yield* Semaphore.make(1)

  return (read: Effect.Effect<ParticipantView | null, WorkspaceError>, immediate: boolean) =>
    immediate
      ? foreground.withPermit(read.pipe(Effect.provideService(ThreadReadPolicy, () => 'Wait')))
      : background.withPermit(read.pipe(Effect.provideService(ReaderPriority, 'Maintenance')))
})

const watch = (
  sql: SqlClient.SqlClient,
  { changes, agentBusy }: ThreadExecution['Service'],
  admit: Effect.Success<typeof makeWatchReads>,
  conversation: ThreadId,
  rosterOnly: boolean,
) =>
  Stream.suspend(() => {
    let previous: ParticipantView | null | undefined
    let archiveRevision = changes.archiveRevision()

    const subscription = changes.subscribeRelated((id, change) => {
      if (change === 'Read' || ((rosterOnly || previous === null) && change !== 'Interactive')) {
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
      let started = false

      const take = inbox.takeAfter((pending) =>
        pending.has('Interactive') ? 0n : reads.remaining(),
      )

      return Effect.gen(function* () {
        const immediate = !started || (yield* take).has('Interactive')
        const revision = changes.archiveRevision()

        started = true

        reads.mark()

        const read = previous === undefined ? participantView : refreshParticipantView
        const snapshot = read(sql, conversation, agentBusy, rosterOnly)

        const next = yield* Effect.raceFirst(admit(snapshot, immediate), inbox.interactive).pipe(
          Effect.catchIf(
            (error) => error.reason === 'Busy',
            () => Effect.sync(() => inbox.wake('Durable')),
          ),
        )

        if (next === undefined) {
          return
        }

        previous = next

        archiveRevision = revision

        return next ?? { conversation, participants: [], messages: [], collaboration: false }
      })
    }).pipe(Stream.changes)
  })

const makeParticipants = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const execution = yield* ThreadExecution
  const admit = yield* makeWatchReads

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
    watch: (id: ThreadId, rosterOnly = false) => watch(sql, execution, admit, id, rosterOnly),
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
