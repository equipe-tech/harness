import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import { Deferred, Effect, Fiber, Layer, Stream } from 'effect'
import type { Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import {
  assistantText,
  exec,
  hold,
  loopLayer,
  parkedRun,
  responseEnded,
  savedRun,
  signal,
  stop,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import type { ModelRequest, ProviderEvent } from './model-provider.ts'
import { roomScenario, roomTarget } from './room-posts.fixture.ts'
import { savePost, savePostOfUser, turnOffRoom, turnOnRoom } from './room-posts.ts'
import { unattendedRequests } from './run-authority.ts'
import { TaskDelegation } from './task-delegation.ts'
import { ThreadCoordination } from './thread-coordination.ts'
import { provide } from './thread-notices.fixture.ts'
import { ThreadStore } from './thread-store.ts'

const author = ThreadId.make('a')
const member = ThreadId.make('b')

const post = (sql: SqlClient.SqlClient, text: string) =>
  savePost(sql, {
    threadId: author,
    runId: RunId.make('source'),
    post: RoomPostId.make(text),
    text,
  })

const notes = (request: ModelRequest) =>
  request.messages.flatMap((message) =>
    message._tag === 'RunNote' && /\n#\d+ from /.test(message.text) ? [message.text] : [],
  )

const withLoop = <E>(
  provider: ReturnType<typeof provide>,
  store: ThreadStore['Service'],
  program: (loop: AgentLoop['Service']) => Effect.Effect<void, E>,
  coordination?: ThreadCoordination['Service'],
) =>
  Effect.flatMap(AgentLoop, program).pipe(
    Effect.provide(loopLayer(provider.layer, [], Layer.succeed(ThreadStore, store))),
    Effect.provide(TaskDelegation.layer()),
    Effect.provide(coordination ? Layer.succeed(ThreadCoordination, coordination) : Layer.empty),
  )

const start = Effect.fnUntraced(function* (loop: AgentLoop['Service']) {
  yield* loop.submit(member, 'Check it.', 'Interrupt')

  yield* loop.run(member)
})

const responding = (...end: ReadonlyArray<ProviderEvent>) => {
  const entered = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  const stream = () =>
    Stream.make(assistantText('Working.')).pipe(
      Stream.concat(
        Stream.fromEffect(Effect.andThen(signal(entered), Deferred.await(release))).pipe(
          Stream.drain,
        ),
      ),
      Stream.concat(Stream.fromIterable(end)),
    )

  const send = (sql: SqlClient.SqlClient) =>
    Effect.fnUntraced(function* (loop: AgentLoop['Service']) {
      const running = yield* Effect.forkChild(start(loop))

      yield* Deferred.await(entered)

      yield* post(sql, 'New finding')

      yield* loop.signalRead(member)

      yield* signal(release)

      yield* Fiber.join(running)
    })

  return { stream, send }
}

test('a post leaves the streaming response whole and opens the next request with one note', () =>
  roomScenario((sql, store) => {
    const { stream, send } = responding(exec('one', '1'), responseEnded('ToolUse'))

    const provider = provide([
      stream,
      () => Stream.make(exec('two', '2'), responseEnded('ToolUse')),
      stop,
    ])

    return Effect.gen(function* () {
      yield* withLoop(provider, store, send(sql))

      const next = provider.requestAt(1)

      expect(notes(provider.requestAt(0))).toEqual([])

      expect(
        next.messages.find((message) => message._tag === 'ModelResponse')?.items,
      ).toMatchObject([
        { _tag: 'AssistantText', text: 'Working.' },
        { _tag: 'ToolCall', toolCallId: 'one' },
      ])

      expect(notes(next)).toEqual([expect.stringContaining('#1 from thread "a"')])
      expect(notes(provider.requestAt(2))).toEqual(notes(next))

      expect(
        (yield* store.read(member)).filter((event) => event._tag === 'RoomPostsRead'),
      ).toHaveLength(1)
    })
  }))

test('a post during request construction replaces the request before the provider sees it', () =>
  roomScenario((sql, store) => {
    const provider = provide([stop])
    const selecting = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()

    return withLoop(
      provider,
      store,
      Effect.fnUntraced(function* (loop) {
        const running = yield* Effect.forkChild(start(loop))

        yield* Deferred.await(selecting)

        yield* post(sql, 'Before streaming')

        const reading = yield* Effect.forkChild(loop.signalRead(member), { startImmediately: true })

        yield* signal(release)

        yield* Fiber.join(reading)

        yield* Fiber.join(running)

        expect(provider.requests).toHaveLength(1)
        expect(notes(provider.requestAt(0))).toEqual([expect.stringContaining('Before streaming')])
      }),
      {
        allowed: () =>
          signal(selecting).pipe(Effect.andThen(Deferred.await(release)), Effect.as('Room')),
        execute: () => Effect.die('Unexpected call'),
      },
    )
  }))

test('a refused read retries with the new room and never puts the old text in the request', () =>
  roomScenario((sql, store) =>
    Effect.gen(function* () {
      const provider = provide([stop])

      const { room } = yield* post(sql, 'Old text')

      const replaceOnce = yield* Effect.cached(
        Effect.gen(function* () {
          yield* turnOffRoom(sql, { ...roomTarget, room }, 1)

          yield* turnOnRoom(sql, roomTarget)

          yield* post(sql, 'New text')
        }).pipe(Effect.orDie),
      )

      const changing = ThreadStore.of({
        ...store,
        unreadRoomPosts: (id) => store.unreadRoomPosts(id).pipe(Effect.tap(replaceOnce)),
      })

      yield* withLoop(provider, changing, start)

      expect(notes(provider.requestAt(0))).toEqual([expect.stringContaining('New text')])
      expect(notes(provider.requestAt(0))[0]).not.toContain('Old text')
      expect(yield* store.unreadRoomPosts(member)).toBeUndefined()
    }),
  ))

test('a read takes the newest sixteen posts in order and clears all twenty unread posts', () =>
  roomScenario((sql, store) =>
    Effect.gen(function* () {
      for (let sequence = 1; sequence <= 20; sequence += 1) {
        yield* post(sql, String(sequence))
      }

      yield* withLoop(provide([stop]), store, start)

      const reads = (yield* store.read(member)).filter((event) => event._tag === 'RoomPostsRead')

      expect(reads).toMatchObject([{ through: 20, older: 4 }])

      expect(reads[0]?.posts.map(({ sequence }) => sequence)).toEqual([
        5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
      ])

      expect(yield* store.unreadRoomPosts(member)).toBeUndefined()
    }),
  ))

test('a post during the final response waits for another run and survives a restart after the read', () =>
  roomScenario((sql, store) =>
    Effect.gen(function* () {
      const { stream, send } = responding(responseEnded())
      const received = yield* Deferred.make<void>()
      const provider = provide([stream, () => hold(received), stop])

      yield* withLoop(provider, store, send(sql))

      yield* withLoop(provider, store, (loop) => loop.run(member))

      expect(provider.requests).toHaveLength(1)
      expect((yield* store.read(member)).at(-1)?._tag).toBe('RunEnded')
      expect(yield* store.unreadRoomPosts(member)).toMatchObject({ unread: 1 })

      yield* withLoop(provider, store, (loop) =>
        Effect.raceFirst(start(loop), Deferred.await(received)),
      )

      expect(notes(provider.requestAt(1))).toEqual([expect.stringContaining('New finding')])

      yield* withLoop(provider, store, (loop) => loop.run(member))

      expect(provider.requestAt(2).runId).toBe(provider.requestAt(1).runId)
      expect(notes(provider.requestAt(2))).toEqual(notes(provider.requestAt(1)))

      expect(
        (yield* store.read(member)).filter((event) => event._tag === 'RoomPostsRead'),
      ).toHaveLength(1)
    }),
  ))

test('a parked coordinator interrupted between the read and the response resumes with the same note', () =>
  roomScenario((sql, store) =>
    Effect.gen(function* () {
      const received = yield* Deferred.make<void>()
      const provider = provide([() => hold(received), stop])

      yield* store.appendBatch(member, parkedRun({}, { review: 'Check the fix.' }))

      yield* post(sql, 'Ready to review')

      yield* withLoop(provider, store, (loop) =>
        Effect.raceFirst(loop.run(member), Deferred.await(received)),
      )

      expect(notes(provider.requestAt(0))).toEqual([expect.stringContaining('Ready to review')])

      yield* withLoop(provider, store, (loop) => loop.run(member))

      expect(provider.requestAt(1).runId).toBe(savedRun)
      expect(notes(provider.requestAt(1))).toEqual([expect.stringContaining('Ready to review')])

      expect(
        (yield* store.read(member)).filter((event) => event._tag === 'RoomPostsRead'),
      ).toHaveLength(1)
    }),
  ))

test('an incoming request reads broadcasts without gaining authority or resetting its request limit', () =>
  roomScenario((sql, store) =>
    Effect.gen(function* () {
      const provider = provide([stop])

      yield* store.append(member, {
        _tag: 'ThreadRequested',
        runId: RunId.make('earlier'),
        toolCallId: ToolCallId.make('request'),
        request: InputId.make('earlier'),
        target: author,
        text: 'Review.',
        notify: false,
      })

      const { room } = yield* post(sql, 'Team decision')

      yield* savePostOfUser(
        sql,
        {
          ...roomTarget,
          room,
          post: RoomPostId.make('user'),
          text: 'Human update',
          mentions: [],
        },
        () => InputId.make('unused'),
      )

      yield* withLoop(
        provider,
        store,
        Effect.fnUntraced(function* (loop) {
          yield* loop.submit(
            member,
            'Check.',
            'FollowUp',
            InputId.make('incoming'),
            [],
            undefined,
            undefined,
            [],
            {
              thread: author,
              request: InputId.make('incoming'),
              kind: 'Request',
            },
          )

          yield* loop.run(member)
        }),
        {
          allowed: () => Effect.succeed('Room'),
          execute: () => Effect.die('Unexpected call'),
        },
      )

      const request = provider.requestAt(0)
      const events = yield* store.read(member)

      expect(notes(request)).toEqual([expect.stringContaining('Human update')])
      expect(notes(request)[0]).toContain('Team decision')

      expect(
        events.filter(({ _tag }) => _tag === 'InputQueued' || _tag === 'InputAccepted'),
      ).toMatchObject([
        { _tag: 'InputQueued', inputId: 'incoming' },
        { _tag: 'InputAccepted', inputId: 'incoming' },
      ])

      expect(unattendedRequests(events)).toBe(1)

      expect(request.tools.map(({ name }) => name)).toEqual([
        'exec',
        'wait',
        'ask',
        'delegate',
        'message_worker',
        'stop_worker',
        'send_notice',
        'post_room',
      ])

      const cells = request.tools.find(({ name }) => name === 'exec')?.description

      expect(cells).toContain('tools.room')
      expect(cells).not.toContain('organize_thread')
      expect(cells).not.toContain('group_threads')
    }),
  ))

test('only members get post_room directly and room inside code mode', () =>
  roomScenario((_sql, store) => {
    const provider = provide([
      stop,
      () =>
        Stream.make(
          toolCall('post_room', 'share', { text: 'Done', mention: ['a'] }),
          responseEnded('ToolUse'),
        ),
      () =>
        Stream.make(
          exec(
            'lookup',
            'await tools.room({action:"members"}); await tools.room({action:"read", before: 12, limit: 50})',
          ),
          responseEnded('ToolUse'),
        ),
      stop,
    ])

    const calls: Array<[string, Schema.Json]> = []
    let joined = false

    return withLoop(
      provider,
      store,
      Effect.fnUntraced(function* (loop) {
        yield* start(loop)

        joined = true

        yield* start(loop)

        const outside = provider.requestAt(0).tools
        const inside = provider.requestAt(1).tools

        expect(outside.map(({ name }) => name)).toEqual([
          'exec',
          'wait',
          'ask',
          'delegate',
          'message_worker',
          'stop_worker',
          'start_thread',
          'message_thread',
          'cancel_thread_request',
          'send_notice',
        ])

        expect(outside.find(({ name }) => name === 'exec')?.description).not.toContain('tools.room')
        expect(inside.at(-1)?.name).toBe('post_room')
        expect(inside.find(({ name }) => name === 'exec')?.description).toContain('tools.room')

        expect(calls).toEqual([
          ['post_room', { text: 'Done', mention: ['a'] }],
          ['cell:room', { action: 'members' }],
          ['cell:room', { action: 'read', before: 12, limit: 50 }],
        ])
      }),
      {
        allowed: () => Effect.succeed(joined ? 'Room' : 'Requests'),
        execute: ({ nested }, name, args) =>
          Effect.sync(() => {
            calls.push([nested ? 'cell:' + name : name, args])

            return '{}'
          }),
      },
    )
  }))
