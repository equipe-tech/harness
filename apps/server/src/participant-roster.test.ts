import { expect, test } from 'bun:test'

import {
  ReaderPriority,
  residentDatabaseWorkers,
  serverDatabase,
} from '@harness/agent-loop/thread-database'
import { ThreadId } from '@harness/contracts/ids'
import { Context, Deferred, Effect, Fiber, Layer, Queue, Redacted, Stream } from 'effect'
import { Statement } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { fixture, queued } from '../../../packages/thread-runtime/src/thread-lifecycle.fixture.ts'
import { access } from './attachments.fixture.ts'
import { Participants } from './participants.ts'
import { previewProjectFolders } from './preview-workspace.ts'
import { readOnlyExecution } from './read-only-execution.ts'
import { run } from './scenario.test-utils.ts'
import { serveWorkspace } from './server.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { ThreadExecution } from './thread-execution.ts'
import { setCollaboration } from './thread-requests.fixture.ts'
import { workspaceStream } from './workspace-rpc.fixture.ts'
import { localWorkspace } from './workspace.ts'

const linked = Effect.gen(function* () {
  const { catalog, id: origin, store, filename, authority } = yield* fixture

  const add = (conversation: ThreadId, key: string) =>
    catalog.participants.place(
      {
        conversation,
        id: ThreadId.make(key),
        title: 'Reviewer',
        model: 'fixture',
        thinking: 'low',
        speed: 'standard',
      },
      { cwd: '/project', project: '/project', systemPrompt: '' },
    )

  const { id: conversation } = yield* add(origin, '55bae772-6877-42fc-aa61-9398cd960b10')
  const { id: participant } = yield* add(conversation, 'fb6c273d-410b-4c75-82fe-8bce7887c4c6')

  yield* store.append(participant, { ...queued, conversation })

  const changes = makeThreadChanges()
  const execution = Layer.succeed(ThreadExecution, { ...readOnlyExecution, changes })

  const participants = yield* Layer.build(
    Participants.layer(filename).pipe(Layer.provide(execution)),
  )

  return {
    catalog,
    conversation,
    participant,
    origin,
    filename,
    authority,
    execution,
    participants,
    changes,
  }
})

test('the roster socket omits saved exchanges while retaining origin and permissions', () =>
  run(
    Effect.gen(function* () {
      const { conversation, participant, origin, filename, authority, execution, participants } =
        yield* linked

      yield* setCollaboration(filename, false)

      const { url } = yield* serveWorkspace({
        port: 0,
        token: access,
        workspace: localWorkspace(filename, authority),
        folders: previewProjectFolders,
        execution,
        participants: Layer.succeedContext(participants),
      })

      const headers = { authorization: `Bearer ${Redacted.value(access)}` }

      const roster = yield* Stream.toPull(
        workspaceStream(url, (client) =>
          client.WatchParticipants({ conversation, rosterOnly: true }, { headers }),
        ),
      )

      const full = yield* Stream.toPull(
        workspaceStream(url, (client) => client.WatchParticipants({ conversation }, { headers })),
      )

      const links = { conversation, origin, participants: [participant], collaboration: false }

      expect(yield* roster).toEqual([{ ...links, messages: [] }])

      expect(yield* full).toMatchObject([
        { ...links, messages: [{ participant, state: 'Queued', text: 'Next' }] },
      ])
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('the roster skips history and run progress but follows permission and link changes', () =>
  run(
    Effect.gen(function* () {
      const { catalog, conversation, participant, origin, filename, participants, changes } =
        yield* linked

      const { watch } = Context.get(participants, Participants)

      const updates = yield* Stream.toQueue(watch(conversation, true), { capacity: 4 }).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) =>
          /\b(?:FROM|JOIN)\s+thread_events\b/iu.test(statement.compile()[0])
            ? Effect.die('Unexpected exchange history read')
            : Effect.succeed(statement),
        ),
      )

      const links = { conversation, participants: [participant], messages: [] }

      expect(yield* Queue.take(updates)).toEqual({ ...links, origin, collaboration: true })

      yield* setCollaboration(filename, false)

      changes.publish(participant, 'Durable')

      changes.publish(participant, 'RunEnded')

      changes.publish(participant, 'Released')

      changes.publish(ThreadId.make('unrelated'), 'Interactive')

      yield* TestClock.adjust('1 second')

      expect(yield* Queue.clear(updates)).toEqual([])

      changes.publishWorkspace()

      expect(yield* Queue.take(updates)).toEqual({ ...links, origin, collaboration: false })

      yield* catalog.archives.archive(origin, 5)

      changes.publishArchive(origin)

      expect(yield* Queue.take(updates)).toEqual({ ...links, collaboration: false })
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('established roster and exchange watches clear suspended links and resume only when both thread and project return', () =>
  run(
    Effect.gen(function* () {
      const { catalog, conversation, participant, origin, participants, changes } = yield* linked
      const { watch } = Context.get(participants, Participants)
      const roster = yield* Stream.toPull(watch(conversation, true))
      const full = yield* Stream.toPull(watch(conversation))
      const links = { conversation, origin, participants: [participant], collaboration: true }
      const hidden = { conversation, participants: [], messages: [], collaboration: false }
      const messages = [{ participant, text: 'Next', state: 'Queued' }]

      expect(yield* roster).toEqual([{ ...links, messages: [] }])
      expect(yield* full).toMatchObject([{ ...links, messages }])

      yield* catalog.archives.archive(conversation, 5)

      changes.publishArchive(conversation)

      expect(yield* roster).toEqual([hidden])
      expect(yield* full).toEqual([hidden])

      yield* catalog.archives.unarchive(conversation)

      changes.publishArchive(conversation)

      expect(yield* roster).toEqual([{ ...links, messages: [] }])
      expect(yield* full).toMatchObject([{ ...links, messages }])

      yield* catalog.removeProject('/project', 10)

      changes.publishWorkspace()

      expect(yield* roster).toEqual([hidden])
      expect(yield* full).toEqual([hidden])

      expect(yield* Effect.flip(Stream.runHead(watch(conversation)))).toMatchObject({
        reason: 'NotFound',
      })

      yield* catalog.addProject('/project')

      changes.publishWorkspace()

      expect(yield* roster).toEqual([{ ...links, messages: [] }])
      expect(yield* full).toMatchObject([{ ...links, messages }])

      const members = yield* catalog.deletions.snapshot(conversation)

      yield* catalog.deletions.remove(conversation, members, null)

      changes.publish(conversation, 'Interactive')

      expect(yield* Effect.flip(roster)).toMatchObject({ reason: 'NotFound' })
      expect(yield* Effect.flip(full)).toMatchObject({ reason: 'NotFound' })
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('a reply in another thread can revive a watch suspended by project removal', () =>
  run(
    Effect.gen(function* () {
      const { catalog, conversation, participant, origin, participants, changes } = yield* linked
      const { watch } = Context.get(participants, Participants)
      const updates = yield* Stream.toQueue(watch(conversation, true), { capacity: 4 })

      const visible = {
        conversation,
        origin,
        participants: [participant],
        messages: [],
        collaboration: true,
      }

      expect(yield* Queue.take(updates)).toEqual(visible)

      yield* catalog.removeProject('/project', 10)

      changes.publishWorkspace()

      expect(yield* Queue.take(updates)).toEqual({
        conversation,
        participants: [],
        messages: [],
        collaboration: false,
      })

      yield* catalog.restoreThreadProject(participant)

      changes.publish(participant, 'Interactive')

      yield* TestClock.adjust(0)

      expect(yield* Queue.clear(updates)).toEqual([visible])
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('an archive overtakes an in-flight participant refresh without leaking its earlier snapshot', () =>
  run(
    Effect.gen(function* () {
      const { catalog, conversation, participant, filename, participants, changes } = yield* linked
      const { watch } = Context.get(participants, Participants)
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const pull = yield* Stream.toPull(watch(conversation))

      expect(yield* pull).toMatchObject([{ collaboration: true }])

      yield* setCollaboration(filename, false)

      changes.publish(participant, 'Durable')

      const updates = yield* pull.pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) =>
          statement.compile()[0].includes('FROM thread_participants')
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(statement),
              )
            : Effect.succeed(statement),
        ),
        Effect.forkChild({ startImmediately: true }),
      )

      yield* TestClock.adjust('1 second')

      yield* Deferred.await(started)

      yield* catalog.archives.archive(conversation, 5)

      changes.publishArchive(conversation)

      yield* TestClock.adjust(0)

      yield* Deferred.succeed(release, undefined)

      expect(yield* Fiber.join(updates)).toEqual([
        { conversation, participants: [], messages: [], collaboration: false },
      ])
    }).pipe(Effect.provide(TestClock.layer())),
  ))

const residentWatch = Effect.gen(function* () {
  const { filename, conversation, participant, changes, execution } = yield* linked
  const database = yield* TestClock.withLive(Layer.build(residentDatabaseWorkers(filename)))

  const { reader } = yield* serverDatabase(filename).pipe(
    Effect.provide(database),
    Effect.filterOrFail((db) => db !== undefined),
  )

  const { watch } = yield* Participants.pipe(
    Effect.provide(Participants.layer(filename)),
    Effect.provide(execution),
    Effect.provide(database),
  )

  const pull = yield* Stream.toPull(watch(conversation))

  expect(yield* pull).toMatchObject([{ collaboration: true }])

  yield* setCollaboration(filename, false)

  changes.publish(participant, 'Durable')

  return { reserve: reader.reserve, pull }
})

test('workspace reads pass a queued background participant refresh', () =>
  run(
    Effect.gen(function* () {
      const { reserve, pull } = yield* residentWatch
      const start = Effect.forkChild({ startImmediately: true })
      const order: Array<string> = []

      yield* reserve

      const { refresh, workspace } = yield* Effect.gen(function* () {
        yield* reserve

        const refresh = yield* start(
          pull.pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              if (statement.compile()[0].includes('FROM thread_participants')) {
                order.push('participant')
              }

              return Effect.succeed(statement)
            }),
          ),
        )

        yield* TestClock.adjust('1 second')

        const workspace = yield* start(
          reserve.pipe(
            Effect.provideService(ReaderPriority, 'Workspace'),
            Effect.tap(() => Effect.sync(() => order.push('workspace'))),
            Effect.scoped,
          ),
        )

        return { refresh, workspace }
      }).pipe(Effect.scoped)

      yield* Fiber.join(workspace)

      expect(yield* Fiber.join(refresh)).toMatchObject([{ collaboration: false }])
      expect(order).toEqual(['workspace', 'participant'])
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('the same participant watch retries a rejected background read after reader pressure clears', () =>
  run(
    Effect.gen(function* () {
      const { reserve, pull } = yield* residentWatch
      const start = Effect.forkChild({ startImmediately: true })

      const pending = yield* Effect.gen(function* () {
        yield* reserve

        yield* reserve

        const queued = yield* Effect.forEach(['Thread', 'Maintenance'] as const, (priority) =>
          Effect.replicateEffect(
            start(Effect.scoped(reserve).pipe(Effect.provideService(ReaderPriority, priority))),
            64,
          ),
        )

        const refresh = yield* start(pull)

        yield* TestClock.adjust('250 millis')

        yield* Fiber.interruptAll(queued.flat())

        return refresh
      }).pipe(Effect.scoped)

      yield* TestClock.adjust('1 second')

      expect(yield* Fiber.join(pending)).toMatchObject([{ collaboration: false }])
    }).pipe(Effect.provide(TestClock.layer())),
  ))
