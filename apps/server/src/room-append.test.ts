import { beforeAll, expect, test } from 'bun:test'

import {
  hasUnreadRoomPosts,
  savePost,
  savePostOfUser,
  turnOnRoom,
} from '@harness/agent-loop/room-posts'
import { residentDatabaseWorkers, serverDatabase } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect } from 'effect'

import { run } from './scenario.test-utils.ts'
import { projectPair } from './thread-requests.fixture.ts'

const runId = RunId.make('reading')

const grouped = Effect.gen(function* () {
  const pair = yield* projectPair

  const { groups } = yield* pair.policy.group({
    action: 'create',
    project: pair.project,
    threads: [pair.source, pair.target],
    name: 'Build',
  })

  return { ...pair, group: groups[0]?.id ?? 'missing' }
})

const prepare = Effect.fnUntraced(function* (store: ThreadStore['Service'], thread: ThreadId) {
  const pending = yield* store.unreadRoomPosts(thread)

  if (!pending) {
    return yield* Effect.die('Expected unread posts')
  }

  const { room, through, unread, posts } = pending

  const event: ThreadEventData = {
    _tag: 'RoomPostsRead',
    runId,
    room,
    through,
    older: unread - posts.length,
    posts,
  }

  return (rest: ReadonlyArray<ThreadEventData> = []) =>
    store.appendBatch(thread, [event, ...rest], undefined, {
      room: { thread, room, through, unread },
    })
})

const open = (filename: string) =>
  Effect.gen(function* () {
    const database = yield* serverDatabase(filename)

    if (!database) {
      return yield* Effect.die('Expected server database workers')
    }

    return { store: yield* ThreadStore, sql: database.writer.sql, reader: database.reader }
  })

const workers =
  (filename: string) =>
  <A, E>(effect: Effect.Effect<A, E, ThreadStore>) =>
    effect.pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(residentDatabaseWorkers(filename)),
      Effect.scoped,
    )

const scenario = Effect.gen(function* () {
  const { database, source, target, project, group, policy, allow } = yield* grouped

  const before = yield* Effect.gen(function* () {
    const { store, sql, reader } = yield* open(database)

    const post = (text: string) =>
      savePost(sql, { threadId: source, runId, post: RoomPostId.make(text), text })

    yield* turnOnRoom(sql, { project, group })

    yield* store.append(source, { _tag: 'RunEnded', runId: RunId.make('earlier') })

    const beforeAgent = yield* store.readForRun(source)

    yield* post('before leaving')

    const afterAgent = yield* store.readForRun(source)
    const stale = yield* prepare(store, target)

    yield* policy.group({ action: 'remove', project, threads: [target] })

    const left = {
      appended: yield* stale(),
      pending: yield* store.unreadRoomPosts(target),
      events: yield* store.read(target),
    }

    yield* policy.group({ action: 'add', project, threads: [target], group, expectedGroup: null })

    yield* post('after returning')

    const read = yield* prepare(store, target)

    yield* allow(false)

    const disabled = {
      appended: yield* read(),
      pending: yield* hasUnreadRoomPosts(reader, target),
    }

    yield* allow(true)

    const beforeUser = yield* store.readForRun(source)

    yield* savePostOfUser(
      sql,
      { project, group, post: RoomPostId.make('user'), text: 'newer', mentions: [] },
      () => InputId.make('unused'),
    )

    const afterUser = yield* store.readForRun(source)

    yield* sql`
      CREATE TRIGGER reject_end BEFORE INSERT ON thread_events
      WHEN json_extract(NEW.payload, '$._tag') = 'RunEnded' BEGIN SELECT RAISE(ABORT, 'rejected'); END
    `

    const rollback = {
      result: yield* Effect.result(read([{ _tag: 'RunEnded', runId }])),
      events: yield* store.read(target),
      pending: yield* store.unreadRoomPosts(target),
    }

    yield* sql`DROP TRIGGER reject_end`

    const committed = yield* read()
    const repeated = yield* read()

    return {
      left,
      disabled,
      rollback,
      committed,
      repeated,
      beforeAgent,
      afterAgent,
      beforeUser,
      afterUser,
    }
  }).pipe(workers(database))

  const after = yield* Effect.gen(function* () {
    const { store, reader } = yield* open(database)
    const events = yield* store.read(target)
    const pending = yield* store.unreadRoomPosts(target)
    const last = yield* prepare(store, target)

    yield* last()

    return {
      events,
      pending,
      unread: yield* hasUnreadRoomPosts(reader, target),
      final: yield* store.read(target),
    }
  }).pipe(workers(database))

  return { before, after }
})

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await run(scenario)
}, 40_000)

test('the writer checks membership and unread rows at append, and commits only the posts read', () => {
  const { before, after } = observed

  expect(before.left).toEqual({ appended: [], pending: undefined, events: [] })
  expect(before.disabled).toEqual({ appended: [], pending: true })

  expect(before.rollback).toMatchObject({
    result: { _tag: 'Failure', failure: { operation: 'append' } },
    events: [],
    pending: { unread: 2, through: 3 },
  })

  expect(before.committed).toMatchObject([{ _tag: 'RoomPostsRead', through: 2 }])
  expect(before.repeated).toEqual([])

  expect(after.events).toMatchObject([
    { _tag: 'RoomPostsRead', through: 2, posts: [{ text: 'after returning' }] },
  ])

  expect(after.pending).toMatchObject({
    unread: 1,
    through: 3,
    posts: [{ sequence: 3, text: 'newer', author: null }],
  })

  expect(after.unread).toBe(false)
  expect(after.final).toMatchObject([{ through: 2 }, { through: 3 }])
})

test('posting from an agent or the user keeps resident histories available', () => {
  const { before } = observed

  expect(before.afterAgent).toBe(before.beforeAgent)
  expect(before.afterUser).toBe(before.beforeUser)
})
