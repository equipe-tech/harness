import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { BunFileSystem } from '@effect/platform-bun'
import { savePost, turnOnRoom } from '@harness/agent-loop/room-posts'
import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { installLifecycleEvents, ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import type { GroupThreads, RoomLog } from '@harness/contracts/coordination'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { RoomId, RoomPostId } from '@harness/contracts/room'
import type { RoomFailure } from '@harness/contracts/room'
import { Context, Effect, Layer, Option } from 'effect'
import { SqlClient } from 'effect/sql'

import { makeCoordination } from './coordination.ts'
import { seedRoom } from './room-logs.fixture.ts'
import { threadCatalogLayer } from './thread-runtime.ts'
import { runScenario, startProject } from './thread-starts.fixture.ts'

const project = '/project'
const a = ThreadId.make('a')
const b = ThreadId.make('b')
const c = ThreadId.make('c')
const web = { id: 'web', name: 'Web' }
const apiLog = { room: RoomId.make('room-api'), group: 'api', sequence: 1 }
const refused = { _tag: 'WorkspaceError', reason: 'InvalidSettings' }
const changed = { _tag: 'RoomError', reason: 'Changed' }

const roomProject = Effect.gen(function* () {
  const setup = yield* startProject

  yield* Layer.build(ThreadStore.sqlite(setup.filename))

  const db = yield* Effect.acquireRelease(
    Effect.sync(() => new Database(setup.filename)),
    (open) => Effect.sync(() => open.close()),
  )

  seedRoom(db, project, [], 1, { id: 'orphan', name: 'Orphan' })

  const logs = () =>
    db
      .query(`SELECT group_id, COUNT(sequence) AS posts FROM rooms
      LEFT JOIN room_posts ON room_posts.room = rooms.id GROUP BY group_id ORDER BY group_id`)
      .all()

  return { ...setup, db, logs, coordination: makeCoordination(setup.filename) }
})

const orphan = { group_id: 'orphan', posts: 1 }

const roomWriter = Effect.fnUntraced(function* (filename: string) {
  return Context.get(yield* Layer.build(threadDatabaseWriter(filename)), SqlClient.SqlClient)
})

test('opening a pre-room database through the catalog alone preserves members and events', () =>
  runScenario(
    Effect.gen(function* () {
      const { filename, thread, catalog } = yield* startProject

      yield* catalog.create({ ...thread, startId: a })

      using db = new Database(filename)

      db.exec(`
        UPDATE threads SET thread_group = '{"id":"api","name":"API"}' WHERE id = 'a';
        CREATE TABLE thread_events (
          thread_id TEXT, sequence INTEGER, recorded_at INTEGER, payload TEXT, PRIMARY KEY (thread_id, sequence)
        ) WITHOUT ROWID;
        INSERT INTO thread_events VALUES ('a', 1, 42, '{"_tag":"RunEnded","runId":"first"}');
      `)

      const sql = yield* roomWriter(filename)

      yield* installLifecycleEvents(sql)

      yield* Layer.build(threadCatalogLayer(filename))

      const { room } = yield* turnOnRoom(sql, { project, group: 'api' })

      expect(db.query('SELECT thread_id FROM room_members WHERE room = ?').values(room)).toEqual([
        ['a'],
      ])

      expect(
        db.query('SELECT thread_id, sequence, recorded_at, payload FROM thread_events').values(),
      ).toEqual([['a', 1, 42, '{"_tag":"RunEnded","runId":"first"}']])
    }),
  ))

test('the 32 posts of a run still count after the author moves to a second room', () =>
  runScenario(
    Effect.gen(function* () {
      const { db, filename, thread, catalog, coordination, logs } = yield* roomProject

      for (const id of [a, b, c]) {
        yield* catalog.create({ ...thread, origin: undefined, startId: id })
      }

      seedRoom(db, project, [a, b], 0)

      seedRoom(db, project, [c], 0, web)

      const sql = yield* roomWriter(filename)
      const runId = RunId.make('first')

      const post = (id: number) =>
        savePost(sql, {
          threadId: a,
          runId,
          post: RoomPostId.make(String(id)),
          text: 'Note',
        })

      for (let sequence = 1; sequence <= 32; sequence++) {
        yield* post(sequence)
      }

      yield* coordination.group({
        project,
        action: 'add',
        group: 'web',
        expectedGroup: 'api',
        threads: [a],
      })

      expect(yield* Effect.flip(post(33))).toMatchObject({ reason: 'RunLimit' })

      expect(logs()).toEqual([
        { group_id: 'api', posts: 32 },
        orphan,
        { group_id: 'web', posts: 0 },
      ])
    }),
  ))

const placed = (posts: number) =>
  Effect.gen(function* () {
    const { db, thread, catalog, coordination, logs } = yield* roomProject

    for (const id of [a, b, c]) {
      yield* catalog.create({ ...thread, origin: undefined, startId: id })
    }

    seedRoom(db, project, [a], posts)

    seedRoom(db, project, [b], 2, web)

    db.run("UPDATE threads SET position = 10 WHERE id = 'a'")

    return { db, catalog, coordination, logs }
  })

type Edit = {
  readonly name: string
  readonly apply: (
    coordination: ReturnType<typeof makeCoordination>,
    consent: Pick<typeof GroupThreads.Type, 'deletesRooms'>,
  ) => Effect.Effect<unknown, RoomFailure>
}

const edits: ReadonlyArray<Edit> = [
  {
    name: 'ungroup',
    apply: ({ group }, consent) =>
      group({ project, action: 'ungroup', group: 'api', name: 'API', threads: [a], ...consent }),
  },
  {
    name: 'remove from the named group',
    apply: ({ group }, consent) =>
      group({ project, action: 'remove', group: 'api', threads: [a], ...consent }),
  },
  {
    name: 'remove from the selection',
    apply: ({ group }, consent) => group({ project, action: 'remove', threads: [a], ...consent }),
  },
  {
    name: 'create',
    apply: ({ group }, consent) =>
      group({ project, action: 'create', name: 'Next', threads: [a], ...consent }),
  },
  {
    name: 'add',
    apply: ({ group }, consent) =>
      group({
        project,
        action: 'add',
        group: 'web',
        expectedGroup: 'api',
        threads: [a],
        ...consent,
      }),
  },
  {
    name: 'place into a group',
    apply: ({ place }, consent) =>
      place({
        project,
        group: 'web',
        anchor: b,
        side: 'Below',
        expectedMemberships: [{ thread: a, group: 'api' }],
        ...consent,
      }),
  },
  {
    name: 'place outside a group',
    apply: ({ place }, consent) =>
      place({
        project,
        group: null,
        anchor: c,
        side: 'Above',
        expectedMemberships: [{ thread: a, group: 'api' }],
        ...consent,
      }),
  },
]

test.each(edits)('$name requires the exact log and leaves unrelated rooms alone', ({ apply }) =>
  runScenario(
    Effect.gen(function* () {
      const { db, coordination, logs } = yield* placed(1)

      expect(yield* Effect.flip(apply(coordination, {}))).toMatchObject(refused)

      for (const stale of [
        { ...apiLog, sequence: 0 },
        { ...apiLog, sequence: 2 },
        { ...apiLog, room: RoomId.make('replaced') },
      ]) {
        const edit = apply(coordination, { deletesRooms: [stale] })

        expect(yield* Effect.result(edit)).toMatchObject({ _tag: 'Failure', failure: changed })
      }

      expect(
        db
          .query(
            "SELECT json_extract(thread_group, '$.id') AS id, position FROM threads WHERE id = 'a'",
          )
          .get(),
      ).toEqual({ id: 'api', position: 10 })

      expect(logs()).toEqual([{ group_id: 'api', posts: 1 }, orphan, { group_id: 'web', posts: 2 }])

      yield* apply(coordination, {
        deletesRooms: [apiLog, { group: 'orphan', room: RoomId.make('room-orphan'), sequence: 1 }],
      })

      expect(logs()).toEqual([orphan, { group_id: 'web', posts: 2 }])
    }),
  ),
)

test.each(edits)('$name ends an empty room without confirmation', ({ apply }) =>
  runScenario(
    Effect.gen(function* () {
      const { coordination, logs } = yield* placed(0)

      yield* apply(coordination, {})

      expect(logs()).toEqual([orphan, { group_id: 'web', posts: 2 }])
    }),
  ),
)

test('an archived coordinator holds the room until that coordinator is deleted', () =>
  runScenario(
    Effect.gen(function* () {
      const { coordination, catalog, logs } = yield* placed(1)

      yield* coordination.group({
        project,
        action: 'add',
        group: 'api',
        expectedGroup: null,
        threads: [c],
      })

      yield* catalog.archives.archive(c, 1)

      yield* coordination.group({ project, action: 'remove', threads: [a] })

      expect(logs()).toEqual([{ group_id: 'api', posts: 1 }, orphan, { group_id: 'web', posts: 2 }])

      const members = yield* catalog.deletions.snapshot(c)

      expect(yield* Effect.flip(catalog.deletions.remove(c, members, null))).toMatchObject({
        _tag: 'ThreadDeletionChanged',
      })

      yield* catalog.deletions.remove(c, members, null, [], apiLog)

      expect(logs()).toEqual([orphan, { group_id: 'web', posts: 2 }])
    }),
  ))

test('regrouping the last two threads requires both logs and rolls back their unread rows', () =>
  runScenario(
    Effect.gen(function* () {
      const { db, coordination, logs } = yield* placed(1)

      db.run(`INSERT INTO room_unread (thread_id, room, sequence, mentioned)
        VALUES ('a', 'room-api', 1, 0), ('b', 'room-web', 2, 0)`)

      const regroup = (deletesRooms: NonNullable<typeof GroupThreads.Type.deletesRooms>) =>
        coordination.group({
          project,
          action: 'create',
          name: 'Next',
          threads: [a, b],
          deletesRooms,
        })

      expect(yield* Effect.flip(regroup([apiLog]))).toMatchObject(refused)

      expect((yield* coordination.get(project)).groups).toEqual([
        { id: 'api', name: 'API', threads: [a] },
        { id: 'web', name: 'Web', threads: [b] },
      ])

      expect(logs()).toEqual([{ group_id: 'api', posts: 1 }, orphan, { group_id: 'web', posts: 2 }])

      expect(db.query('SELECT thread_id FROM room_unread ORDER BY thread_id').all()).toEqual([
        { thread_id: 'a' },
        { thread_id: 'b' },
      ])

      const result = yield* regroup([
        apiLog,
        { group: 'web', room: RoomId.make('room-web'), sequence: 2 },
      ])

      expect(result.groups).toEqual([{ id: expect.any(String), name: 'Next', threads: [a, b] }])
      expect(logs()).toEqual([orphan])
      expect(db.query('SELECT room FROM room_posts').all()).toEqual([{ room: 'room-orphan' }])
    }),
  ))

const spill = (filename: string, threadId: ThreadId) =>
  Effect.flatMap(ToolOutputSpill, (output) =>
    output.render(
      { threadId, runId: RunId.make('run'), toolCallId: ToolCallId.make('read') },
      { prefix: '', body: 'private', maxTokens: 0, truncated: false },
    ),
  ).pipe(
    Effect.provide(ToolOutputSpill.forDatabase(filename)),
    Effect.provide(BunFileSystem.layer),
    Effect.map((content) => {
      const path = /Full output: ([^\n]+)\]$/.exec(content)?.[1]

      if (!path) {
        throw new Error('Expected a spill file')
      }

      return Bun.file(path)
    }),
  )

const coordinator = Effect.gen(function* () {
  const { catalog, thread, ...rest } = yield* roomProject
  const id = yield* catalog.create(thread)

  return { id, catalog, ...rest }
})

const failedStart = Effect.gen(function* () {
  const { catalog, thread, reserve, ...rest } = yield* roomProject
  const { id } = yield* reserve

  yield* catalog.create({ ...thread, startId: id })

  yield* catalog.starts.settle(id, 'WorktreeConflict')

  return { id, catalog, ...rest }
})

const deletionCases = [
  { name: 'coordinator', setup: coordinator, failed: false },
  { name: 'placed failed start', setup: failedStart, failed: true },
]

test.each(deletionCases)(
  'deleting a $name rechecks the log before purging tool output',
  ({ setup, failed }) =>
    runScenario(
      Effect.gen(function* () {
        const { db, filename, id, catalog, logs } = yield* setup

        seedRoom(db, project, [id], 1)

        const output = yield* spill(filename, id)
        const members = yield* catalog.deletions.snapshot(id)
        const remove = (room?: RoomLog) => catalog.deletions.remove(id, members, null, [], room)

        expect(yield* Effect.flip(remove())).toMatchObject({ _tag: 'ThreadDeletionChanged' })

        expect(yield* Effect.flip(remove({ ...apiLog, sequence: 0 }))).toMatchObject({
          _tag: 'ThreadDeletionChanged',
        })

        expect(yield* catalog.deletions.snapshot(id)).toEqual([{ id, sequence: 0 }])
        expect(yield* catalog.deletions.failedStart(id)).toBe(failed)
        expect(logs()).toEqual([{ group_id: 'api', posts: 1 }, orphan])
        expect(yield* Effect.promise(() => output.text())).toBe('private')

        expect(yield* remove(apiLog)).toEqual([id])
        expect(yield* catalog.find(id)).toEqual(Option.none())
        expect(yield* catalog.deletions.failedStart(id)).toBe(false)
        expect(logs()).toEqual([orphan])
        expect(yield* Effect.promise(() => output.exists())).toBe(false)
      }),
    ),
)

test.each(deletionCases)(
  'deleting a $name closes an empty room without confirmation',
  ({ setup }) =>
    runScenario(
      Effect.gen(function* () {
        const { db, id, catalog, logs } = yield* setup

        seedRoom(db, project, [id], 0)

        const members = yield* catalog.deletions.snapshot(id)

        yield* catalog.deletions.remove(id, members, null)

        expect(logs()).toEqual([orphan])
      }),
    ),
)
