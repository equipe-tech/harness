import { BunServices } from '@effect/platform-bun'
import { roomPost, savePostOfUser, turnOnRoom } from '@harness/agent-loop/room-posts'
import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { Mention } from '@harness/contracts/mention'
import { RoomPostId } from '@harness/contracts/room'
import type { RoomId } from '@harness/contracts/room'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Clock, Context, Deferred, Effect, Layer, Queue } from 'effect'
import type { Scope } from 'effect'
import { SqlClient, Statement } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { RoomDelivery } from './room-delivery.ts'
import { reply, runTimed } from './scenario.test-utils.ts'
import { ThreadCreation } from './thread-creation.ts'
import { ThreadExecution } from './thread-execution.ts'
import { projectPair, requestServer, scripted } from './thread-requests.fixture.ts'

export const timed = <A, E>(program: Effect.Effect<A, E, BunServices.BunServices | Scope.Scope>) =>
  Effect.runPromise(runTimed(program.pipe(Effect.provide(BunServices.layer))))

const mention = (thread: ThreadId, start: number, end: number): Mention => ({
  start,
  end,
  target: { _tag: 'Thread', thread },
})

export const queued = (thread: ThreadId, name: string): ThreadEventData => ({
  _tag: 'InputQueued',
  inputId: InputId.make('room:' + name),
  text: `  @Search\n${name}  `,
  mentions: [mention(thread, 2, 9)],
  attachments: [],
  delivery: 'Interrupt',
})

export const deliveryRoom = Effect.gen(function* () {
  const pair = yield* projectPair
  const { database, directory, project, source, target, policy } = pair
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
  const sql = Context.get(yield* Layer.build(threadDatabaseWriter(database)), SqlClient.SqlClient)

  const { groups } = yield* policy.group({
    action: 'create',
    project,
    threads: [source, target],
    name: 'Build',
  })

  const group = groups[0]?.id ?? 'missing'
  const { room } = yield* turnOnRoom(sql, { project, group })

  const save = (
    name: string,
    options: { room?: RoomId; thread?: ThreadId; both?: boolean; resend?: true } = {},
  ) => {
    const mentions = [mention(options.thread ?? target, 2, 9)]

    if (options.both) {
      mentions.push(mention(source, 10, 14))
    }

    return savePostOfUser(
      sql,
      {
        project,
        group,
        room: options.room ?? room,
        post: RoomPostId.make(name),
        text: `  @Search${options.both ? ' @API' : ''}\n${name}  `,
        mentions,
        ...(options.resend && { resend: true }),
      },
      (thread) => InputId.make(`room:${name}${thread === source ? ':source' : ''}`),
    )
  }

  const state = (name: string, thread = target) =>
    roomPost(sql, RoomPostId.make(name)).pipe(
      Effect.map((saved) => saved?.post.deliveries?.find((entry) => entry.thread === thread)),
    )

  const server = (provider = scripted(reply('Done.'))) =>
    requestServer(database, directory, provider)

  return { ...pair, room, group, save, state, store, server, sql }
})

type Server = Effect.Success<ReturnType<typeof requestServer>>

type Room = Effect.Success<typeof deliveryRoom>

export const placeStartingThread = Effect.fnUntraced(function* (
  { project, group }: Room,
  { catalog }: Server,
) {
  const inputId = InputId.make('first')
  const selection = { model: 'stub', thinking: 'low', speed: 'standard' }
  const text = 'First task'

  const reserve = catalog.starts
    .reserve({
      ...selection,
      project,
      group,
      checkout: { _tag: 'Current' },
      inputId,
      background: true,
      text,
    })
    .pipe(Effect.filterOrFail((entry) => entry._tag === 'Start'))

  const { id } = yield* reserve

  yield* catalog.create({
    ...selection,
    startId: id,
    origin: inputId,
    group,
    cwd: project,
    systemPrompt: 'Fixture',
  })

  return { first: { id, inputId, text }, retry: reserve }
})

export const released = Effect.fnUntraced(function* ({ execution }: Server, thread: ThreadId) {
  const changes = yield* execution.changes.subscribe(thread)

  while (execution.agentBusy(thread)) {
    yield* changes.take
  }
})

export const openDelivery = Effect.fnUntraced(function* (
  room: Room,
  { execution, creation }: Server,
  submit: ThreadExecution['Service']['submit'] = execution.submit,
) {
  const clock = yield* TestClock.testClockWith(Effect.succeed)
  const delayed = yield* Queue.unbounded<void>()
  const changes = yield* Queue.unbounded<{ room: RoomId; post: RoomPostId }>()

  const context = yield* Layer.build(RoomDelivery.layer(room.database)).pipe(
    Effect.provideService(ThreadCreation, creation),
    Effect.provideService(ThreadExecution, { ...execution, submit }),
    Effect.provideService(Clock.Clock, {
      ...clock,
      sleep: (duration) => Effect.andThen(Queue.offer(delayed, undefined), clock.sleep(duration)),
    }),
  )

  const delivery = Context.get(context, RoomDelivery)

  yield* delivery.subscribe((id, post) => Queue.offerUnsafe(changes, { room: id, post }))

  const settled = Effect.fnUntraced(function* (name: string, thread: ThreadId = room.target) {
    let state = yield* room.state(name, thread)

    while (state?.state === 'Sending') {
      yield* Queue.take(changes)

      state = yield* room.state(name, thread)
    }

    return state
  })

  return { ...delivery, settled, delayed: Queue.take(delayed), changed: Queue.take(changes) }
})

export const failedStartQueue = Effect.fnUntraced(function* (failure: WorkspaceError['reason']) {
  const room = yield* deliveryRoom
  const server = yield* room.server()
  const { first } = yield* placeStartingThread(room, server)

  yield* server.catalog.starts.settle(first.id, failure)

  yield* room.save('First', { thread: first.id })

  yield* room.save('Later', { thread: first.id })

  return { room, id: first.id, delivery: yield* openDelivery(room, server) }
})

export const pauseEmptyRead = Effect.fnUntraced(function* (room: Room, server: Server) {
  const reading = yield* Deferred.make<void>()
  const finish = yield* Deferred.make<void>()

  const emptyRead: Statement.Transformer = (statement, sql) => {
    const [query, params] = statement.compile()

    if (
      !query.includes('room_deliveries') ||
      !params.includes(room.target) ||
      Deferred.isDoneUnsafe(reading)
    ) {
      return Effect.succeed(statement)
    }

    return Deferred.succeed(reading, undefined).pipe(
      Effect.andThen(Deferred.await(finish)),
      Effect.as(sql`SELECT 1 WHERE 0`),
    )
  }

  const delivery = yield* openDelivery(room, server).pipe(
    Effect.provideService(Statement.CurrentTransformer, emptyRead),
  )

  yield* delivery.deliver([room.target])

  yield* Deferred.await(reading)

  return { ...delivery, finish: Deferred.succeed(finish, undefined) }
})

export const rejectedDeliveries = Effect.gen(function* () {
  const room = yield* deliveryRoom
  const { source, project, policy } = room

  yield* room.save('Queued')

  yield* room.store.append(room.target, queued(room.target, 'Queued'))

  yield* room.save('Checkout', { both: true })

  yield* room.save('Account')

  yield* room.save('Refused')

  yield* room.save('Recovered')

  yield* policy.group({ action: 'remove', project, threads: [source] })

  const failures: Array<WorkspaceError['reason']> = [
    'WorktreeMissing',
    'WorktreeMissing',
    'InvalidAccount',
    'InvalidInput',
    'InvalidInput',
    'InvalidInput',
  ]

  const server = yield* room.server()

  const delivery = yield* openDelivery(room, server, (...args) => {
    const reason = failures.shift()

    return reason ? Effect.fail(new WorkspaceError({ reason })) : server.execution.submit(...args)
  })

  return { room, delivery }
})

export const holdRoomSubmit = Effect.fnUntraced(function* (room: Room, server: Server) {
  const started = yield* Deferred.make<void>()
  const resume = yield* Deferred.make<void>()
  const attempts: Array<{ inputId: InputId; requestedAt: number | undefined }> = []

  const delivery = yield* openDelivery(room, server, (request, mentions, options) =>
    Effect.gen(function* () {
      attempts.push({ inputId: request.inputId, requestedAt: options?.deferred?.requestedAt })

      yield* Deferred.succeed(started, undefined)

      yield* Deferred.await(resume)

      return yield* server.execution.submit(request, mentions, options)
    }),
  )

  return {
    ...delivery,
    attempts,
    started: Deferred.await(started),
    resume: Deferred.succeed(resume, undefined),
  }
})
