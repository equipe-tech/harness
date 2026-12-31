import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { savedWatches } from '@harness/agent-loop/background-waits'
import { savePost } from '@harness/agent-loop/room-posts'
import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { InputId, RunId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, Layer } from 'effect'

import { deliveryRoom, timed } from './room-delivery.fixture.ts'
import { changesAccount, fromPeer, queuedOutcome, sent } from './thread-requests.events.fixture.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

test('the workspace distinguishes a room listener from a check with the same name', () =>
  timed(
    Effect.gen(function* () {
      const { database, source, target, store, sql, room } = yield* deliveryRoom
      const runId = RunId.make('listen')
      const name = 'Room: Build'

      yield* savedWatches(sql).save({
        threadId: source,
        id: 1,
        runId,
        name,
        watch: {
          startedAt: 0,
          deadline: 10_000,
          target: { kind: 'check', command: 'true', interval: 10 },
        },
      })

      yield* savedWatches(sql).save({
        threadId: target,
        id: 2,
        runId,
        name,
        watch: { startedAt: 0, deadline: 10_000, target: { kind: 'room', room, until: 'post' } },
      })

      yield* store.append(source, { _tag: 'RunEnded', runId })

      yield* store.append(target, { _tag: 'RunEnded', runId })

      yield* Effect.gen(function* () {
        const reader = yield* WorkspaceReader
        const { threads } = yield* reader.readWorkspace()

        expect(threads.find(({ id }) => id === source)).toMatchObject({ waitingFor: [name] })
        expect(threads.find(({ id }) => id === source)).not.toHaveProperty('listening')

        expect(threads.find(({ id }) => id === target)).toMatchObject({
          waitingFor: [name],
          listening: true,
        })

        yield* savePost(sql, {
          threadId: source,
          runId,
          post: RoomPostId.make('wake'),
          text: 'Ready',
        })

        const after = yield* reader.readWorkspace()
        const met = after.threads.find(({ id }) => id === target)

        expect(met).toMatchObject({ waitingFor: [name] })
        expect(met).not.toHaveProperty('listening')

        yield* store.append(target, {
          _tag: 'RoomPostsRead',
          room,
          runId,
          through: 1,
          older: 0,
          posts: [{ author: source, sequence: 1, postedAt: 0, text: 'Ready' }],
        })

        const peerRun = RunId.make('peer')

        yield* store.appendBatch(target, [
          { ...sent(runId, source, 'peer-review'), title: 'Peer review' },
          queuedOutcome(source, 'earlier', 'An earlier result'),
          ...fromPeer(InputId.make('peer-run'), peerRun, source),
          ...changesAccount(peerRun),
        ])

        const heldByPeer = (yield* reader.readWorkspace()).threads.find(({ id }) => id === target)

        expect(heldByPeer).toMatchObject({ waitingFor: ['Peer review'] })
        expect(heldByPeer).not.toHaveProperty('listening')
      }).pipe(
        Effect.provide(localWorkspace(database, yield* makeThreadAuthority)),
        Effect.provide(residentDatabaseWorkers(database)),
      )
    }),
  ))

const workspaceReaders = {
  inline: () => Layer.empty,
  worker: residentDatabaseWorkers,
}

test.each(['inline', 'worker'] as const)(
  '%s workspace readers open a legacy catalog before the watch migration',
  (reader) =>
    timed(
      Effect.gen(function* () {
        const { database, target, store } = yield* deliveryRoom
        const runId = RunId.make('check')

        yield* store.append(target, { _tag: 'RunEnded', runId })

        using legacy = new Database(database)

        legacy.exec(`
          DROP TABLE background_waits;
          CREATE TABLE background_waits (
            thread_id TEXT NOT NULL, id INTEGER NOT NULL, run_id TEXT NOT NULL,
            name TEXT NOT NULL, ready INTEGER NOT NULL, input_id TEXT,
            PRIMARY KEY (thread_id, id)
          );
        `)

        legacy.run('INSERT INTO background_waits VALUES (?, 7, ?, ?, 1, NULL)', [
          target,
          runId,
          'Deploy',
        ])

        const workspace = yield* WorkspaceReader.use((service) => service.readWorkspace()).pipe(
          Effect.provide(localWorkspace(database, yield* makeThreadAuthority)),
          Effect.provide(workspaceReaders[reader](database)),
        )

        const thread = workspace.threads.find(({ id }) => id === target)

        expect(thread).toMatchObject({ status: 'Running', waitingFor: ['Deploy'] })
        expect(thread).not.toHaveProperty('listening')

        expect(
          legacy
            .query("SELECT name FROM pragma_table_info('background_waits') WHERE name = 'watch'")
            .all(),
        ).toEqual([])
      }),
    ),
)
