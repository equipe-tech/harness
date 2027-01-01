import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { Context, Effect, Layer, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { Participants } from './participants.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { ThreadExecution } from './thread-execution.ts'
import { requestServer, setCollaboration } from './thread-requests.fixture.ts'

const participant = ThreadId.make('55bae772-6877-42fc-aa61-9398cd960b10')
const inputId = InputId.make('review')

const fixture = Effect.gen(function* () {
  const { database, directory, id: conversation } = yield* threadProject

  const { creation, execution, store, catalog } = yield* requestServer(
    database,
    directory,
    scriptedProvider([]),
  )

  const services = yield* Layer.build(
    Participants.layer(database).pipe(Layer.provide(Layer.succeed(ThreadExecution, execution))),
  )

  const { watch } = Context.get(services, Participants)

  const listen = Effect.gen(function* () {
    const updates = yield* Stream.toQueue(watch(conversation), { capacity: 8 })
    const initial = yield* Queue.take(updates)
    const drain = TestClock.adjust(0).pipe(Effect.andThen(Queue.clear(updates)))

    return { initial, drain }
  })

  const add = creation.addParticipant({
    conversation,
    id: participant,
    title: 'Reviewer',
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
  })

  return {
    database,
    conversation,
    changes: execution.changes,
    store,
    archives: catalog.archives,
    listen,
    add,
  }
})

test('a participant command interrupts a paced refresh but an unrelated thread cannot', () =>
  run(
    Effect.gen(function* () {
      const { conversation, changes, store, listen, add } = yield* fixture

      yield* add

      const { initial, drain } = yield* listen

      expect(initial.participants).toEqual([participant])

      yield* store.append(participant, {
        _tag: 'InputQueued',
        conversation,
        inputId,
        text: 'Review the contract.',
        delivery: 'FollowUp',
        mentions: [],
        attachments: [],
      })

      changes.publish(participant, 'Durable')

      expect(yield* drain).toEqual([])

      changes.publish(ThreadId.make('unrelated'), 'Interactive')

      expect(yield* drain).toEqual([])

      changes.publish(participant, 'Interactive')

      expect(yield* drain).toMatchObject([{ messages: [{ inputId, state: 'Queued' }] }])

      yield* store.append(participant, { _tag: 'InputWithdrawn', inputId })

      changes.publish(participant, 'Durable')

      expect(yield* drain).toEqual([])

      yield* TestClock.adjust('1 second')

      expect(yield* drain).toMatchObject([{ messages: [{ inputId, state: 'Cancelled' }] }])
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('the participant watch reflects link, archive, restore and collaboration changes immediately', () =>
  run(
    Effect.gen(function* () {
      const { database, changes, archives, listen, add } = yield* fixture
      const { initial, drain } = yield* listen

      expect(initial.participants).toEqual([])

      yield* add

      expect(yield* drain).toMatchObject([{ participants: [participant] }])

      yield* archives.archive(participant, 5)

      changes.publishArchive(participant)

      expect(yield* drain).toMatchObject([{ participants: [] }])

      yield* archives.unarchive(participant)

      changes.publishArchive(participant)

      expect(yield* drain).toMatchObject([{ participants: [participant] }])

      yield* setCollaboration(database, false)

      changes.publishWorkspace()

      expect(yield* drain).toMatchObject([{ collaboration: false }])
    }).pipe(Effect.provide(TestClock.layer())),
  ))
