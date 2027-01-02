import { beforeAll, expect, test } from 'bun:test'

import { savedWatches } from '@harness/agent-loop/background-waits'
import { savePost, savePostOfUser, turnOffRoom, turnOnRoom } from '@harness/agent-loop/room-posts'
import { roomBudget } from '@harness/agent-loop/room-wakes'
import { residentDatabaseWorkers, serverDatabase } from '@harness/agent-loop/thread-database'
import { commitThreadInput } from '@harness/agent-loop/thread-input'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { hasUnreadRoomPosts } from '@harness/agent-loop/unread-room-posts'
import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { RoomId, RoomPostId } from '@harness/contracts/room'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect } from 'effect'

import { readyPeer } from './board-wake-dispatch.fixture.ts'
import { deliveryRoom, holdRoomSubmit, timed } from './room-delivery.fixture.ts'
import { run, tagged } from './scenario.test-utils.ts'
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

    const { room } = yield* turnOnRoom(sql, { project, group })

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
      { project, group, room, post: RoomPostId.make('user'), text: 'newer', mentions: [] },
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

const heldDelivery = Effect.fnUntraced(function* (room: Effect.Success<typeof deliveryRoom>) {
  const server = yield* room.server()
  const delivery = yield* holdRoomSubmit(room, server)

  yield* delivery.deliver((yield* room.save('Old')).recipients)

  yield* delivery.started

  return delivery
})

test('moving a member after the delivery check prevents the worker append', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { database, policy, project, target, store } = room

      yield* Effect.gen(function* () {
        const delivery = yield* heldDelivery(room)

        yield* policy.group({ action: 'create', name: 'Other', project, threads: [target] })

        yield* delivery.resume

        expect(yield* delivery.settled('Old')).toEqual({ thread: target, state: 'Left' })
        expect(yield* store.read(target)).toEqual([])
      }).pipe(Effect.provide(residentDatabaseWorkers(database)))
    }),
  ))

test('closing and reopening the room after the delivery check discards the old input', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { project, group, target, store } = room
      const delivery = yield* heldDelivery(room)

      yield* turnOffRoom(room.sql, { project, group, room: room.room }, 1)

      const reopened = yield* turnOnRoom(room.sql, { project, group })

      yield* delivery.deliver((yield* room.save('New', { room: reopened.room })).recipients)

      yield* delivery.resume

      expect(yield* delivery.settled('New')).toEqual({ thread: target, state: 'Sent' })
      expect(yield* room.state('Old')).toBeUndefined()

      expect(tagged(yield* store.read(target), 'InputQueued')).toMatchObject([
        { inputId: 'room:New' },
      ])
    }),
  ))

const reviewInput = Effect.fnUntraced(function* ({
  room,
  store,
  target,
  save,
}: Effect.Success<typeof deliveryRoom>) {
  const { post } = yield* save('Review')
  const inputId = InputId.make('room:Review')
  const deferred = { room, requestedAt: 0 }

  return (pending = deferred, id = inputId) =>
    commitThreadInput(
      store,
      target,
      {
        inputId: id,
        text: post.text,
        mentions: [{ start: 2, end: 9, target: { _tag: 'Thread', thread: target } }],
        account: undefined,
        attachmentIds: [],
        delivery: 'Interrupt',
        deferred: pending,
      },
      false,
      undefined,
      undefined,
    )
})

test.each([
  { stage: 'parked', last: 'ResponseEnded' },
  { stage: 'charged', last: 'ToolCallFinished' },
])('a $stage Board call accepts a pending Room delivery', ({ stage, last }) =>
  timed(
    Effect.gen(function* () {
      const room = yield* readyPeer
      const { store, target, charge } = room
      const submit = yield* reviewInput(room)

      yield* Effect.when(charge, Effect.succeed(stage === 'charged'))

      const before = yield* store.read(target)

      expect(before.at(-1)).toMatchObject({ _tag: last })
      expect(yield* submit()).toMatchObject({ inputId: 'room:Review', interrupt: true })

      const added = yield* store.read(target)

      expect(added.slice(before.length)).toMatchObject([{ inputId: 'room:Review' }])
    }),
  ),
)

test('removing a project before the first append refuses the still-pending delivery', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { catalog } = yield* room.server()
      const submit = yield* reviewInput(room)

      yield* catalog.removeProject(room.project, 1)

      expect(yield* room.state('Review')).toEqual({ thread: room.target, state: 'Sending' })

      expect(yield* Effect.flip(submit())).toMatchObject({
        _tag: 'DeferredInputRefused',
        reason: 'DeliveryChanged',
      })

      expect(yield* room.store.read(room.target)).toEqual([])
    }),
  ))

test('only the pending delivery may queue input and its receipt outlives the room', () =>
  timed(
    Effect.gen(function* () {
      const fixture = yield* deliveryRoom
      const { room, store, target, save, sql, allow, project, group } = fixture
      const submit = yield* reviewInput(fixture)
      const inputId = InputId.make('room:Review')
      const deferred = { room, requestedAt: 0 }

      const refused = { _tag: 'DeferredInputRefused', reason: 'DeliveryChanged' }

      expect(yield* Effect.flip(submit({ ...deferred, requestedAt: 1 }))).toMatchObject(refused)
      expect(yield* Effect.flip(submit(deferred, InputId.make('other')))).toMatchObject(refused)

      expect(yield* Effect.flip(submit({ ...deferred, room: RoomId.make('old') }))).toMatchObject(
        refused,
      )

      yield* sql`UPDATE room_deliveries SET state = 'Left'`

      expect(yield* Effect.flip(submit())).toMatchObject(refused)
      expect(yield* store.read(target)).toEqual([])

      yield* save('Review', { resend: true })

      yield* allow(false)

      expect(yield* submit()).toEqual({ inputId, interrupt: true })

      yield* turnOffRoom(sql, { project, group, room }, 1)

      expect(yield* submit()).toEqual({ inputId, interrupt: false })
      expect(yield* store.read(target)).toMatchObject([{ _tag: 'InputQueued', inputId }])
    }),
  ))

const metWatch = Effect.fnUntraced(function* ({
  database,
  room,
  source,
  target,
}: Effect.Success<typeof deliveryRoom>) {
  const { store, sql } = yield* open(database)

  yield* savedWatches(sql).save({
    threadId: target,
    id: 52,
    runId,
    name: 'Room: Build',
    watch: { startedAt: 0, deadline: 10_000, target: { kind: 'room', room, until: 'post' } },
  })

  yield* store.append(target, { _tag: 'RunEnded', runId })

  expect(
    (yield* savePost(sql, {
      threadId: source,
      runId,
      post: RoomPostId.make('wake'),
      text: 'Ready',
    })).met,
  ).toEqual([target])

  expect(yield* store.backgroundWaits(target)).toMatchObject([
    { id: 52, ready: true, inputId: null, watch: { outcome: { result: 'met' } } },
  ])

  const inputId = InputId.make('stale-wake')

  const refuse = Effect.gen(function* () {
    expect(
      yield* store.appendBatch(
        target,
        [
          {
            _tag: 'InputQueued',
            inputId,
            text: '',
            delivery: 'FollowUp',
            continuation: true,
            background: [
              {
                id: 52,
                status: 'completed',
                watch: { result: 'met', output: '', room: { posts: 1 } },
              },
            ],
            mentions: [],
            attachments: [],
          },
        ],
        undefined,
        { threadId: target, roomWatch: 52 },
      ),
    ).toEqual([])

    expect(
      tagged(yield* store.read(target), 'InputQueued').map((event) => event.inputId),
    ).not.toContain(inputId)

    expect(yield* store.backgroundWaits(target)).toEqual([
      {
        id: 52,
        runId,
        name: 'Room: Build',
        ready: true,
        inputId: null,
        watch: { startedAt: 0, deadline: 10_000, target: { kind: 'room', room, until: 'post' } },
      },
    ])
  })

  return { store, sql, refuse }
})

test('the worker refuses a stale room follow-up after a read refunds its wake', () =>
  timed(
    Effect.gen(function* () {
      const fixture = yield* deliveryRoom

      yield* Effect.gen(function* () {
        const { store, refuse } = yield* metWatch(fixture)
        const read = yield* prepare(store, fixture.target)

        expect(yield* read()).toMatchObject([{ _tag: 'RoomPostsRead' }])

        yield* refuse
      }).pipe(workers(fixture.database))
    }),
  ))

test('the worker refunds a met wake if collaboration is turned off before queueing', () =>
  timed(
    Effect.gen(function* () {
      const fixture = yield* deliveryRoom

      yield* Effect.gen(function* () {
        const { store, sql, refuse } = yield* metWatch(fixture)
        const { room, target, allow } = fixture

        yield* allow(false)

        expect((yield* roomBudget(sql, room)).used).toBe(1)
        expect((yield* store.backgroundWaits(target))[0]?.watch?.outcome?.result).toBe('met')

        yield* refuse

        expect((yield* roomBudget(sql, room)).used).toBe(0)
      }).pipe(workers(fixture.database))
    }),
  ))
