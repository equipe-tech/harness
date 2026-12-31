import { BunServices } from '@effect/platform-bun'
import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import type { PostToRoom } from '@harness/contracts/room'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Layer } from 'effect'
import { SqlClient, Statement } from 'effect/sql'

import { access, workspaceClient } from './attachments.fixture.ts'
import { localProjectFolders } from './project-folders.ts'
import { deliveryRoom, holdRoomSubmit } from './room-delivery.fixture.ts'
import { Rooms } from './rooms.ts'
import { reply, startedInput, tagged } from './scenario.test-utils.ts'
import { serveWorkspace } from './server.ts'
import { ThreadArchive } from './thread-archive.ts'
import { ThreadCreation } from './thread-creation.ts'
import { ThreadExecution } from './thread-execution.ts'
import { requestServer, scripted } from './thread-requests.fixture.ts'
import { localWorkspace } from './workspace.ts'

type Room = Effect.Success<typeof deliveryRoom>

export const delayedSubmit = Effect.gen(function* () {
  const room = yield* deliveryRoom
  const { target, store } = room
  const runId = RunId.make('working')

  yield* store.appendBatch(target, startedInput(InputId.make('work'), runId))

  const server = yield* room.server()
  const delivery = yield* holdRoomSubmit(room, server)

  yield* delivery.deliver((yield* room.save('Delayed')).recipients)

  yield* delivery.started

  return { target, store, delivery, stop: server.execution.cancel(target, runId) }
})

export const liveRooms = (
  { database, directory }: Room,
  provider = scripted(reply('Done.')),
  beforeSignal?: (id: ThreadId) => Effect.Effect<void>,
) => requestServer(database, directory, provider, undefined, undefined, undefined, { beforeSignal })

type Server = Effect.Success<ReturnType<typeof liveRooms>>

export const roomEventsAfter = Effect.fnUntraced(function* (
  { execution, store }: Server,
  id: ThreadId,
  done: (events: ReadonlyArray<ThreadEvent>) => boolean,
) {
  const inbox = yield* execution.changes.subscribe(id)
  let events = yield* store.read(id)

  while (!done(events)) {
    yield* inbox.take

    events = yield* store.read(id)
  }

  return events
})

export const roomRunEnded = (server: Server, id: ThreadId, count: number) =>
  roomEventsAfter(
    server,
    id,
    (events) => tagged(events, 'RunEnded').length >= count && !server.execution.agentBusy(id),
  )

export const roomClient = Effect.fnUntraced(function* (
  { database, directory }: Room,
  { rooms, execution, creation, catalog, authority }: Effect.Success<ReturnType<typeof liveRooms>>,
  archive: Layer.Layer<ThreadArchive> = ThreadArchive.readOnly,
) {
  const { url } = yield* serveWorkspace({
    port: 0,
    token: access,
    workspace: localWorkspace(database, authority),
    folders: localProjectFolders([], undefined, directory).pipe(
      Layer.provide([Layer.succeed(ThreadCatalog, catalog), BunServices.layer]),
    ),
    execution: Layer.succeed(ThreadExecution, execution),
    creation: Layer.succeed(ThreadCreation, creation),
    rooms: Layer.succeed(Rooms, rooms),
    archive,
  })

  return yield* workspaceClient(url)
})

export const task = (id: ThreadId, text = 'Work') => ({ id, text, inputId: InputId.make(text) })

export const addressed = ({ project, group, room, target }: Room, name: string): PostToRoom => ({
  project,
  group,
  room,
  post: RoomPostId.make(name),
  text: '  @Search\n' + name + '  ',
  mentions: [{ start: 2, end: 9, target: { _tag: 'Thread', thread: target } }],
})

export const holdPost = Effect.fnUntraced(function* ({ database }: Room) {
  const sql = Context.get(yield* Layer.build(threadDatabaseWriter(database)), SqlClient.SqlClient)
  const committed = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()

  const pause = Deferred.succeed(committed, undefined).pipe(Effect.andThen(Deferred.await(release)))

  const transformer: Statement.Transformer = (statement) =>
    statement.compile()[0].includes('INSERT INTO room_posts')
      ? sql.afterCommit(pause).pipe(Effect.as(statement))
      : Effect.succeed(statement)

  return {
    committed: Deferred.await(committed),
    release: Deferred.succeed(release, undefined),
    hold: Effect.provideService(Statement.CurrentTransformer, transformer),
  }
})
