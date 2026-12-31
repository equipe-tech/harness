import { expect, test } from 'bun:test'

import type { ProviderEvent } from '@harness/agent-loop/model-provider'
import { savePost } from '@harness/agent-loop/room-posts'
import { roomBudget } from '@harness/agent-loop/room-wakes'
import { RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import { Effect, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import {
  exec,
  responseEnded,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { continuableWaits } from './continuable-waits.ts'
import { deliveryRoom, released, timed } from './room-delivery.fixture.ts'
import { liveRooms, roomEventsAfter, roomRunEnded, task } from './rooms.fixture.ts'
import { pollUntil, reply, tagged } from './scenario.test-utils.ts'
import { names, scripted } from './thread-requests.fixture.ts'
import { makeThreadWatches } from './thread-watches.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

type Room = Effect.Success<typeof deliveryRoom>

type Server = Effect.Success<ReturnType<typeof liveRooms>>

const result = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

const tool = (event: ProviderEvent) =>
  Stream.make<ReadonlyArray<ProviderEvent>>(event, responseEnded('ToolUse'))

const watch = (until = 'mention') =>
  tool(
    exec(
      'start',
      `text(await tools.watch({action:"start", kind:"room", until:"${until}", timeout:600}))`,
    ),
  )

const identity = (threadId: ThreadId, id = 'post') => ({
  threadId,
  runId: RunId.make('work'),
  toolCallId: ToolCallId.make(id),
})

const post = ({ rooms }: Server, { source, target }: Room, text = 'ready') =>
  rooms.agent(identity(source, text), 'post_room', { text, mention: [target] })

const listening = Effect.fnUntraced(function* (room: Room) {
  let turns = 0
  const provider = scripted(() => (turns++ === 0 ? watch() : reply('Done.')()))
  const server = yield* liveRooms(room, provider)

  yield* server.execution.submit(task(room.target))

  yield* released(server, room.target)

  return { server, provider }
})

const checkListening = Effect.fnUntraced(function* (
  { database, target }: Room,
  { authority, execution: { watches } }: Server,
) {
  const [summary] = watches?.list(target) ?? []

  expect(summary).toMatchObject({ name: 'Room: Build', watch: true, status: 'running' })

  expect(watches?.log(target, summary?.id ?? 0)).toMatchObject({
    output: 'Listening for a mention.',
  })

  expect(yield* continuableWaits(database)).toBe(false)

  const current = yield* WorkspaceReader.use((reader) => reader.GetThread({ id: target })).pipe(
    Effect.provide(localWorkspace(database, authority)),
  )

  expect(current).toMatchObject({ status: 'Running', waitingFor: ['Room: Build'] })

  return summary?.id
})

test('one mention wakes a listening coordinator once without keeping the machine awake', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target, source, store } = room
      const { server, provider } = yield* listening(room)
      const { rooms, execution } = server
      const { watches } = execution

      const id = yield* checkListening(room, server)

      const members = yield* rooms.agent(identity(source), 'room', { action: 'members' })

      expect(result(members)).toMatchObject({
        members: expect.arrayContaining([
          expect.objectContaining({ thread: target, listening: true }),
        ]),
      })

      const pull = yield* Stream.toPull(rooms.watch(room))

      expect(yield* pull).toMatchObject([{ _tag: 'Opened', settings: { budget: { used: 0 } } }])

      const receipt = yield* post(server, room, 'Private text')

      expect(result(receipt)).toMatchObject({ mentioned: [{ thread: target, listening: true }] })

      yield* post(server, room, 'Private text')

      const history = yield* roomRunEnded(server, target, 2)

      expect(tagged(history, 'InputAccepted')).toHaveLength(2)
      expect(tagged(history, 'RunEnded')[0]?.waits).toMatchObject([{ id }])

      expect(tagged(history, 'InputQueued')[1]).toMatchObject({
        continuation: true,
        mayCoordinate: true,
        text: '',
        background: [{ id, watch: { result: 'met', room: { posts: 1 }, output: '' } }],
      })

      const follow = provider.requestAt(2)
      const notes = follow.messages.filter((message) => message._tag === 'RunNote')

      expect(notes.find(({ text }) => text.includes('"Room: Build"'))?.text).toContain(
        '1 matching post',
      )

      expect(notes.find(({ text }) => text.includes('"Room: Build"'))?.text).not.toContain(
        'Private text',
      )

      expect(tagged(history, 'RoomPostsRead')).toMatchObject([
        { posts: [{ text: 'Private text' }] },
      ])

      expect(names(follow)).toContain('message_thread')
      expect(watches?.list(target)).toEqual([])
      expect(yield* store.backgroundWaits(target)).toEqual([])

      yield* TestClock.adjust(100)

      expect(yield* pull).toMatchObject([
        { _tag: 'Posted' },
        { _tag: 'Changed', settings: { budget: { used: 1 } } },
      ])

      yield* execution.submit(task(source, 'Next'))

      yield* released(server, source)

      yield* TestClock.adjust(100)

      expect(yield* pull).toMatchObject([{ _tag: 'Changed', settings: { budget: { used: 0 } } }])

      yield* rooms.change({
        ...room,
        action: { _tag: 'SetBudget', room: room.room, budget: { preset: 'autonomous', hours: 2 } },
      })

      yield* TestClock.adjust(100)

      expect(yield* pull).toMatchObject([
        {
          _tag: 'Changed',
          settings: { budget: { preset: 'autonomous', deadline: 7_200_200, limit: 512 } },
        },
      ])
    }),
  ))

test('reading in another live run takes back the wake, restores the deadline and reports timeout free', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target, sql, store } = room
      const { server } = yield* listening(room)
      const { execution, rooms } = server
      const next = task(target, 'Other')

      yield* store.append(target, {
        _tag: 'InputQueued',
        text: next.text,
        inputId: next.inputId,
        delivery: 'Interrupt',
        mentions: [],
        attachments: [],
      })

      const pull = yield* Stream.toPull(rooms.watch(room))

      yield* pull

      yield* post(server, room)

      yield* TestClock.adjust(100)

      expect(yield* pull).toMatchObject([
        { _tag: 'Posted' },
        { _tag: 'Changed', settings: { budget: { used: 1 } } },
      ])

      expect(yield* store.backgroundWaits(target)).toMatchObject([
        { inputId: null, watch: { outcome: { result: 'met' } } },
      ])

      yield* execution.submit(next)

      yield* released(server, target)

      yield* TestClock.adjust(100)

      expect(yield* pull).toMatchObject([{ _tag: 'Changed', settings: { budget: { used: 0 } } }])
      expect(execution.watches?.list(target)).toMatchObject([{ name: 'Room: Build' }])

      yield* TestClock.adjust('10 minutes')

      const history = yield* roomRunEnded(server, target, 3)

      expect(tagged(history, 'InputQueued')[2]).toMatchObject({
        background: [{ watch: { result: 'timedOut' } }],
      })

      expect(tagged(history, 'RoomPostsRead')).toHaveLength(1)
      expect((yield* roomBudget(sql, room.room)).used).toBe(0)
    }),
  ))

test('a listening member shows the new name of a renamed group', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target, source, project, group, policy, store } = room
      const { server } = yield* listening(room)

      yield* policy.group({
        action: 'rename',
        project,
        group,
        name: 'Ship',
        threads: [source, target],
      })

      yield* server.rooms.refresh

      const [summary] = yield* TestClock.withLive(
        pollUntil(
          Effect.sync(() => server.execution.watches?.list(target) ?? []),
          ([watch]) => watch?.name === 'Room: Ship',
        ),
      )

      expect(summary?.name).toBe('Room: Ship')
      expect(yield* store.backgroundWaits(target)).toMatchObject([{ name: 'Room: Ship' }])
    }),
  ))

test('leaving or closing a room silently ends listening in storage and the environment', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target, source, project, store } = room

      const provider = scripted(({ messages }) =>
        messages.some((message) => message._tag === 'ToolResult') ? reply('Listening.')() : watch(),
      )

      const server = yield* liveRooms(room, provider)

      for (const member of [target, source]) {
        yield* server.execution.submit(task(member))

        yield* released(server, member)

        expect(server.execution.watches?.list(member)).toHaveLength(1)
      }

      yield* room.policy.group({ action: 'remove', project, threads: [target] })

      yield* server.rooms.refresh

      yield* TestClock.withLive(
        pollUntil(
          Effect.sync(() => server.execution.watches?.list(target)),
          (rows) => rows?.length === 0,
        ),
      )

      expect(server.execution.watches?.list(target)).toEqual([])
      expect(server.execution.watches?.list(source)).toHaveLength(1)

      yield* server.rooms.change({
        ...room,
        action: { _tag: 'TurnOff', room: room.room, sequence: 0 },
      })

      yield* TestClock.withLive(
        pollUntil(
          Effect.sync(() => server.execution.watches?.list(source)),
          (rows) => rows?.length === 0,
        ),
      )

      yield* TestClock.adjust('11 minutes')

      expect(server.execution.watches?.list(source)).toEqual([])
      expect(yield* store.backgroundWaits(target)).toEqual([])
      expect(yield* store.backgroundWaits(source)).toEqual([])
      expect(provider.requests).toHaveLength(4)
    }),
  ))

test('only one room watch fits even while met, and the slot returns after cancellation', () =>
  timed(
    Effect.gen(function* () {
      const { database, target, source, sql, store, project, allow } = yield* deliveryRoom

      const watches = yield* makeThreadWatches(database, () => Effect.never, {
        settled: () => undefined,
        changed: () => undefined,
        verify: () => Effect.void,
      })

      const start = watches.service.start(
        { action: 'start', kind: 'room', until: 'post', timeout: 10 },
        { ...identity(target), workingDirectory: project },
      )

      yield* allow(false)

      expect(yield* Effect.flip(start)).toMatchObject({ _tag: 'ToolFailure' })

      yield* allow(true)

      const { id } = yield* start

      expect(yield* Effect.flip(start)).toMatchObject({
        message: expect.stringContaining(String(id)),
      })

      expect(watches.service.active(target)).toMatchObject([{ id, room: { until: 'post' } }])

      expect(yield* watches.service.output(target, id)).toMatchObject({
        state: 'active',
        output: 'Listening for a post.',
      })

      yield* store.append(target, { _tag: 'RunEnded', runId: identity(target).runId })

      yield* savePost(sql, { ...identity(source), post: RoomPostId.make('match'), text: 'x' })

      expect(yield* Effect.flip(start)).toMatchObject({
        message: expect.stringContaining(String(id)),
      })

      expect(yield* watches.service.cancel(target, id)).toBe(true)
      expect(yield* start).toMatchObject({ name: 'Room: Build' })
    }),
  ))

const heldRequest = Effect.gen(function* () {
  const room = yield* deliveryRoom
  const { source, target } = room
  let sent = false
  let heard = false

  const provider = scripted(({ threadId }) => {
    if (threadId === source && !sent) {
      sent = true

      return tool(
        toolCall('message_thread', 'send', { thread: target, text: 'Check', notify: false }),
      )
    }

    if (threadId === target && !heard) {
      heard = true

      return watch()
    }

    return reply('Checked.')()
  })

  const server = yield* liveRooms(room, provider)

  yield* server.execution.submit(task(source))

  const held = yield* roomEventsAfter(server, source, (events) =>
    tagged(events, 'ThreadRequestProgress').some((event) => event.waitingFor !== undefined),
  )

  expect(tagged(held, 'ThreadRequestClosed')).toEqual([])
  expect(tagged(held, 'ThreadRequestProgress').at(-1)?.waitingFor).toEqual(['Room: Build'])

  return { server, room, held, provider }
})

test('cancel_thread_request cancels the room watch without continuing the recipient', () =>
  timed(
    Effect.gen(function* () {
      const {
        room: { source, target, sql, room },
        server,
        held,
      } = yield* heldRequest

      const [requested] = tagged(held, 'ThreadRequested')

      if (!requested) {
        return yield* Effect.die('Missing request')
      }

      yield* released(server, target)

      yield* server.execution.watches?.rooms.refresh ?? Effect.void

      const post = yield* savePost(sql, {
        ...identity(source),
        post: RoomPostId.make('met'),
        mention: [target],
        text: 'Ready',
      })

      expect(post.met).toEqual([target])
      expect((yield* roomBudget(sql, room)).used).toBe(1)

      const receipt = yield* server.coordination.execute(
        { ...identity(source), runId: requested.runId },
        'cancel_thread_request',
        { request: requested.request },
      )

      expect(result(receipt)).toMatchObject({ status: 'cancelled' })
      expect((yield* roomBudget(sql, room)).used).toBe(0)
      expect(server.execution.watches?.list(target)).toEqual([])
      expect(yield* server.store.backgroundWaits(target)).toEqual([])

      yield* TestClock.adjust('11 minutes')

      expect(tagged(yield* server.store.read(target), 'InputAccepted')).toHaveLength(1)
    }),
  ))

test('closing the room ends a request held only by its room watch as cancelled', () =>
  timed(
    Effect.gen(function* () {
      const { server, room } = yield* heldRequest

      yield* server.rooms.change({
        ...room,
        action: { _tag: 'TurnOff', room: room.room, sequence: 0 },
      })

      const history = yield* roomEventsAfter(
        server,
        room.source,
        (events) => tagged(events, 'ThreadRequestClosed').length > 0,
      )

      expect(tagged(history, 'ThreadRequestClosed')).toMatchObject([{ status: 'cancelled' }])
    }),
  ))

test('a listening recipient holds the request and wakes with Notices, not Full', () =>
  timed(
    Effect.gen(function* () {
      const { server, room, provider } = yield* heldRequest
      const { source, target } = room

      yield* post(server, room)

      const closed = yield* roomEventsAfter(
        server,
        source,
        (events) => tagged(events, 'ThreadRequestClosed').length > 0,
      )

      const history = yield* server.store.read(target)
      const follow = provider.requests.filter(({ threadId }) => threadId === target).at(-1)

      expect(tagged(closed, 'ThreadRequestClosed')).toMatchObject([
        {
          status: 'completed',
          answer: 'Checked.',
          targetRun: tagged(history, 'RunEnded')[1]?.runId,
        },
      ])

      expect(tagged(history, 'InputQueued')[1]).toMatchObject({
        mayNotify: true,
        continuation: true,
      })

      expect(tagged(history, 'InputQueued')[1]).not.toHaveProperty('mayCoordinate')
      expect(follow?.tools.map(({ name }) => name)).toContain('post_room')
      expect(follow?.tools.map(({ name }) => name)).not.toContain('message_thread')
    }),
  ))
