import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Context, Effect, Layer, Queue, Redacted, Stream } from 'effect'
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
