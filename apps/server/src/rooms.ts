import type { ToolCallIdentity, ToolFailure } from '@harness/agent-loop/tool-registry'
import type {
  ChangeRoom,
  PostToRoom,
  ReadRoomPosts,
  RoomFailure,
  RoomFrame,
  RoomPage,
  RoomPost,
  RoomSummary,
} from '@harness/contracts/room'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Stream } from 'effect'
import type { Schema } from 'effect'

import { readOnly } from './workspace-unavailable.ts'

export class Rooms extends Context.Service<
  Rooms,
  {
    readonly summaries: ReadonlyArray<RoomSummary>
    readonly change: (request: ChangeRoom) => Effect.Effect<void, RoomFailure>
    readonly post: (request: PostToRoom) => Effect.Effect<RoomPost, RoomFailure>
    readonly read: (request: ReadRoomPosts) => Effect.Effect<RoomPage, RoomFailure>
    readonly watch: (request: RoomSummary) => Stream.Stream<RoomFrame, WorkspaceError>
    readonly agent: (
      identity: ToolCallIdentity,
      name: string,
      args: Schema.Json,
    ) => Effect.Effect<string, ToolFailure | WorkspaceError>
    readonly refresh: Effect.Effect<void>
  }
>()('@harness/server/Rooms') {
  static readonly readOnly = Layer.succeed(Rooms, {
    summaries: [],
    change: readOnly,
    post: readOnly,
    read: readOnly,
    watch: () => Stream.fromEffect(readOnly()),
    agent: readOnly,
    refresh: Effect.void,
  })
}
