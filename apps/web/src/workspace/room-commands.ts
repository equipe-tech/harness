import {
  FinishedTasks,
  ReadFinishedTasks as ReadFinished,
  StoppedTeam,
  StopTeam as Stop,
} from '@harness/contracts/board-view'
import {
  ChangeRoom as Change,
  PostToRoom as Post,
  ReadRoomPosts as Read,
  RoomError,
  RoomFailure,
  roomLimits,
  RoomPage,
  RoomPost,
  RoomSummary,
} from '@harness/contracts/room'
import { Context, Effect, Layer, RcMap, Semaphore } from 'effect'
import { Command } from 'effect/ui'

import { roomKey, RoomLoss } from './room-panel.ts'
import { requireServerSupport, WorkspaceClient } from './services/WorkspaceClient.ts'

export const requireRoomSupport = <A, E extends { readonly _tag: string }, R>(
  request: Effect.Effect<A, E, R>,
) =>
  requireServerSupport(request, undefined, (error) =>
    error instanceof RoomError ? error : undefined,
  )

export class ChangeRoom extends Command.Service<ChangeRoom>()('workspace/ChangeRoom', {
  args: Change.fields,
  error: RoomFailure,
  mode: 'queue',
  group: ['project', 'group'],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => requireRoomSupport(client.ChangeRoom(request)),
    ),
  )
}

class RoomPostOrder extends Context.Service<
  RoomPostOrder,
  RcMap.RcMap<string, Semaphore.Semaphore>
>()('web/RoomPostOrder') {
  static readonly layer = Layer.effect(
    RoomPostOrder,
    RcMap.make({ lookup: (_key: string) => Semaphore.make(1) }),
  )
}

const ordered = <Request extends RoomSummary, A>(
  call: (client: WorkspaceClient['Service'], request: Request) => Effect.Effect<A, RoomFailure>,
) =>
  Effect.gen(function* () {
    const queues = yield* RoomPostOrder
    const client = yield* WorkspaceClient

    return (request: Request) =>
      RcMap.get(queues, roomKey(request)).pipe(
        Effect.flatMap((queue) => queue.withPermit(call(client, request))),
        Effect.scoped,
      )
  })

export class PostToRoom extends Command.Service<PostToRoom>()('workspace/PostToRoom', {
  args: Post.fields,
  success: RoomPost,
  error: RoomFailure,
  mode: 'queue',
  group: ['project', 'group'],
}) {
  static readonly layer = this.toLayer(
    ordered((client, request: Post) => requireRoomSupport(client.PostToRoom(request))),
  ).pipe(Layer.provide(RoomPostOrder.layer))
}

export class CheckRoomPost extends Command.Service<CheckRoomPost>()('workspace/CheckRoomPost', {
  args: RoomSummary.fields,
  success: RoomPage,
  error: RoomFailure,
}) {
  static readonly layer = this.toLayer(
    ordered((client, { project, group }) =>
      requireRoomSupport(client.ReadRoomPosts({ project, group, limit: roomLimits.page })),
    ),
  ).pipe(Layer.provide(RoomPostOrder.layer))
}

export class ReadRoomPosts extends Command.Service<ReadRoomPosts>()('workspace/ReadRoomPosts', {
  args: Read.fields,
  success: RoomPage,
  error: RoomFailure,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => requireRoomSupport(client.ReadRoomPosts(request)),
    ),
  )
}

export class CountLostPosts extends Command.Service<CountLostPosts>()('workspace/CountLostPosts', {
  args: { project: RoomSummary.fields.project, rooms: RoomLoss.fields.rooms },
  success: RoomLoss.fields.rooms,
  error: RoomFailure,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) =>
        ({ project, rooms }) =>
          Effect.forEach(
            rooms,
            ({ group, name }) =>
              requireRoomSupport(client.ReadRoomPosts({ project, group, limit: 1 })).pipe(
                Effect.map(({ room, total }) => ({ group, name, room, posts: total })),
              ),
            { concurrency: 4 },
          ),
    ),
  )
}

export class ReadFinishedTasks extends Command.Service<ReadFinishedTasks>()(
  'workspace/ReadFinishedTasks',
  { args: ReadFinished.fields, success: FinishedTasks, error: RoomFailure },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => requireRoomSupport(client.ReadFinishedTasks(request)),
    ),
  )
}

export class StopTeam extends Command.Service<StopTeam>()('workspace/StopTeam', {
  args: Stop.fields,
  success: StoppedTeam,
  error: RoomFailure,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => requireRoomSupport(client.StopTeam(request)),
    ),
  )
}

export const roomCommandLayer = Layer.mergeAll(
  ChangeRoom.layer,
  PostToRoom.layer,
  CheckRoomPost.layer,
  ReadRoomPosts.layer,
  CountLostPosts.layer,
  ReadFinishedTasks.layer,
  StopTeam.layer,
)
