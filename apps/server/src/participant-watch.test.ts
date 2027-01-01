import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { access, workspaceClient } from './attachments.fixture.ts'
import { Participants } from './participants.ts'
import { localProjectFolders } from './project-folders.ts'
import { reply, run, threadProject } from './scenario.test-utils.ts'
import { serveWorkspace } from './server.ts'
import { threadArchiveLayer } from './thread-archive.ts'
import { ThreadCreation } from './thread-creation.ts'
import { ThreadExecution } from './thread-execution.ts'
import { requestServer, setCollaboration } from './thread-requests.fixture.ts'
import { localWorkspace } from './workspace.ts'
import { worktreeReclaimLayer } from './worktree-reclaim.ts'

const key = ThreadId.make('55bae772-6877-42fc-aa61-9398cd960b10')
const inputId = InputId.make('review')

const fixture = Effect.gen(function* () {
  const { database, directory, id: conversation } = yield* threadProject

  const { creation, execution, store, catalog, authority } = yield* requestServer(
    database,
    directory,
    scriptedProvider([reply('Private answer.')]),
  )

  const services = yield* Layer.build(
    Participants.layer(database).pipe(Layer.provide(Layer.succeed(ThreadExecution, execution))),
  )

  const { watch } = Context.get(services, Participants)

  const listen = Effect.fnUntraced(function* (id = conversation) {
    const updates = yield* Stream.toQueue(watch(id), { capacity: 8 })
    const initial = yield* Queue.take(updates)
    const drain = TestClock.adjust(0).pipe(Effect.andThen(Queue.clear(updates)))

    return { initial, drain }
  })

  const add = (source = conversation, id = key) =>
    creation.addParticipant({
      conversation: source,
      id,
      title: 'Reviewer',
      model: 'stub',
      thinking: 'low',
      speed: 'standard',
    })

  const client = Effect.gen(function* () {
    const base = Layer.merge(Layer.succeed(ThreadCatalog, catalog), BunServices.layer)
    const reclaim = worktreeReclaimLayer().pipe(Layer.provide(base))

    const { url } = yield* serveWorkspace({
      port: 0,
      token: access,
      workspace: localWorkspace(database, authority),
      folders: localProjectFolders([], undefined, directory).pipe(Layer.provide(base)),
      execution: Layer.succeed(ThreadExecution, execution),
      creation: Layer.succeed(ThreadCreation, creation),
      archive: threadArchiveLayer(authority).pipe(Layer.provide([base, reclaim])),
    })

    return yield* workspaceClient(url)
  })

  return {
    database,
    conversation,
    changes: execution.changes,
    store,
    client,
    listen,
    add,
  }
})

test('a participant command interrupts a paced refresh but an unrelated thread cannot', () =>
  run(
    Effect.gen(function* () {
      const { conversation, changes, store, listen, add } = yield* fixture

      const participant = yield* add()

      const { initial, drain } = yield* listen()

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
      const { database, changes, client, listen, add } = yield* fixture
      const rpc = yield* client
      const { initial, drain } = yield* listen()

      expect(initial.participants).toEqual([])

      const participant = yield* add()

      expect(yield* drain).toMatchObject([{ participants: [participant] }])

      yield* rpc.ArchiveThread({ id: participant })

      expect(yield* drain).toMatchObject([{ participants: [] }])

      yield* rpc.UnarchiveThread({ id: participant })

      expect(yield* drain).toMatchObject([{ participants: [participant] }])

      yield* setCollaboration(database, false)

      changes.publishWorkspace()

      expect(yield* drain).toMatchObject([{ collaboration: false }])
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('a private reply restores the reopened thread in its origin and participant watches immediately', () =>
  run(
    Effect.gen(function* () {
      const { client, listen, add } = yield* fixture
      const rpc = yield* client
      const participant = yield* add()
      const child = yield* add(participant, ThreadId.make('f9ab285f-36d1-47c8-a4b4-6e53a8e25019'))

      yield* rpc.ArchiveThread({ id: participant })

      const origin = yield* listen()
      const reverse = yield* listen(child)

      expect(origin.initial.participants).toEqual([])
      expect(reverse.initial.origin).toBeUndefined()

      yield* rpc.SubmitThreadInput({ id: participant, inputId, text: 'Continue privately.' })

      expect(yield* origin.drain).toMatchObject([{ participants: [participant], messages: [] }])
      expect(yield* reverse.drain).toMatchObject([{ origin: participant, messages: [] }])
    }).pipe(Effect.provide(TestClock.layer())),
  ))
